import { pinFixtureNats } from "../../test/nats-fixture.js";
import { shellQuote } from "../../test/fake-pm2-env.js";
import { seedPreparedThreadState, preparedThreadStateTables } from "../../test/prepared-thread-state.js";
import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { listen, spawn } from "bun";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { createChannelRunnerHealthSnapshot, type ChannelRunnerRuntimeStatus } from "../../channels/health.js";
import { runnerReleaseGuardAdapter } from "../../channels/runner-release-status.js";
import { writeRuntimeBootReceipt } from "../../runtime-process-identity.js";
import { dbDeleteChannel, dbGetChannel, dbSaveShadowVerdict } from "../../router/router-db.js";
import { buildChannelsPm2StartArgs } from "../../daemon-stdin.js";
import {
  cleanupIsolatedRaviState,
  createIsolatedRaviState,
  withoutRaviRuntimeContextEnv,
} from "../../test/ravi-state.js";

// Manual v2 contract: hasContext() true makes the contract helpers throw
// ContractError instead of process.exit, which is what tests need.
const actualContext = await import("../context.js");
mock.module("../context.js", () => ({
  ...actualContext,
  hasContext: () => true,
  fail: (message: string) => {
    throw new Error(message);
  },
}));

const {
  buildChannelsLiveStatusJson,
  ChannelsCommands,
  channelConfigReturnSchema,
  classifyChannelRunnerHealth,
  validateChannelRunnerRuntimeTarget,
} = await import("./channels.js");
const { ContractError } = await import("../agent-contract.js");

afterAll(() => mock.restore());

const ORIGINAL_ENV = { ...process.env };
const tempDirs: string[] = [];
let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-channels-cli-");
});

afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
  process.env = { ...ORIGINAL_ENV };
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

interface FakeChannelsRuntime {
  bundlePath: string;
  pm2LogPath: string;
  env: Record<string, string>;
}

function createFakeChannelsRuntime(prefix: string, channelsEntry: Record<string, unknown>): FakeChannelsRuntime {
  const root = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(root);
  const runtimeRoot = join(root, "runtime");
  const bundlePath = join(runtimeRoot, "dist", "bundle", "index.js");
  const fakeBinDir = join(root, "bin");
  const fakePm2Path = join(fakeBinDir, "pm2");
  const pm2LogPath = join(root, "pm2.log");

  mkdirSync(join(bundlePath, ".."), { recursive: true });
  mkdirSync(fakeBinDir, { recursive: true });
  writeFileSync(join(runtimeRoot, "package.json"), JSON.stringify({ name: "ravi.bot", version: "test" }), "utf8");
  writeFileSync(bundlePath, "", "utf8");
  writeFileSync(pm2LogPath, "", "utf8");
  writeFileSync(
    fakePm2Path,
    [
      "#!/bin/sh",
      // Ravi hands pm2 only the allowed names, so the log path is written into the script.
      `printf "%s\\n" "$*" >> ${shellQuote(pm2LogPath)}`,
      // The PATH each `pm2 start` was given: what the new process will run with.
      `if [ "$1" = "start" ]; then printf "%s\\n" "$PATH" >> ${shellQuote(`${pm2LogPath}.start-path`)}; fi`,
      'if [ "$1" = "jlist" ]; then',
      `  printf '%s\\n' '${JSON.stringify([
        {
          name: "ravi",
          pm_id: 1,
          pid: 1234,
          pm2_env: {
            status: "online",
            pm_exec_path: bundlePath,
            pm_cwd: runtimeRoot,
            args: ["daemon", "run"],
            env: {},
          },
          monit: { cpu: 0, memory: 0 },
        },
        { name: "ravi-channels", pm_id: 2, monit: { cpu: 0, memory: 0 }, ...channelsEntry },
      ])}'`,
      "fi",
      "exit 0",
    ].join("\n"),
    "utf8",
  );
  chmodSync(fakePm2Path, 0o755);
  seedPreparedThreadState(join(root, "state"));

  return {
    bundlePath,
    pm2LogPath,
    env: {
      ...withoutRaviRuntimeContextEnv(process.env),
      HOME: join(root, "home"),
      PATH: `${fakeBinDir}${delimiter}${process.env.PATH ?? ""}`,
      RAVI_STATE_DIR: join(root, "state"),
      RAVI_CREDENTIALS_PATH: join(root, "missing-credentials.json"),
      RAVI_BUNDLE: bundlePath,
      RAVI_DAEMON_CWD: runtimeRoot,
      RAVI_SUPPRESS_AUDIT_EVENTS: "1",
      CHANNELS_TEST_PM2_LOG: pm2LogPath,
      PM2_HOME: join(root, "pm2-home"),
    } as Record<string, string>,
  };
}

async function runChannelsCli(args: string[], env: Record<string, string>) {
  const proc = spawn(["bun", "src/cli/index.ts", "channels", ...args], {
    cwd: process.cwd(),
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, status] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, status };
}

const ONLINE_CHANNELS_ENTRY = {
  pid: 5661,
  pm2_env: {
    status: "online",
    pm_exec_path: "/usr/bin/bun",
    pm_cwd: "/old",
    args: ["/old/index.js", "channels", "run"],
    env: {},
  },
};

/**
 * Minimal NATS server that accepts connections and subscriptions but never
 * answers requests, so the channel runner health probe times out exactly like
 * a PM2-online runner whose process stopped serving.
 */
function startSilentNatsServer() {
  return listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        socket.write(
          `INFO ${JSON.stringify({ server_id: "test", version: "2.10.0", proto: 1, max_payload: 1048576 })}\r\n`,
        );
      },
      data(socket, data) {
        for (const line of data.toString().split("\r\n")) {
          if (line.startsWith("PING")) socket.write("PONG\r\n");
        }
      },
    },
  });
}

describe("channels runner lifecycle", () => {
  it("recreates a stopped PM2 entry from the current bundle and persists it", () => {
    const runtime = createFakeChannelsRuntime("ravi-channels-restart-", {
      pid: 0,
      pm2_env: {
        status: "stopped",
        pm_exec_path: "/old/bun",
        pm_cwd: "/old",
        args: ["/old/index.js", "channels", "run"],
        env: {},
      },
    });

    const result = spawnSync("bun", ["src/cli/index.ts", "channels", "restart", "--json"], {
      cwd: process.cwd(),
      encoding: "utf8",
      env: runtime.env,
    });
    const pm2Log = readFileSync(runtime.pm2LogPath, "utf8");

    expect(result.status).toBe(0);
    expect(preparedThreadStateTables(runtime.env.RAVI_STATE_DIR!)).toEqual([
      "thread_schema_fence",
      "thread_schema_write_lease",
    ]);
    expect(result.stderr).toBe("");
    expect(pm2Log).toContain("delete ravi-channels");
    expect(pm2Log).toContain(buildChannelsPm2StartArgs({ bundlePath: realpathSync(runtime.bundlePath) }).join(" "));
    expect(pm2Log).toContain("save --force");
  }, 20_000);

  it("starts the recreated runner with the PATH of the entry it replaces, after the caller's", () => {
    // An SSH command's environment has no login-shell directories; the old runner was started with them.
    const runtime = createFakeChannelsRuntime("ravi-channels-path-", {
      pid: 0,
      pm2_env: {
        status: "stopped",
        pm_exec_path: "/old/bun",
        pm_cwd: "/old",
        args: ["/old/index.js", "channels", "run"],
        env: {},
        PATH: "/opt/login-only/bin:/usr/bin",
      },
    });

    const result = spawnSync("bun", ["src/cli/index.ts", "channels", "restart", "--json"], {
      cwd: process.cwd(),
      encoding: "utf8",
      env: runtime.env,
    });
    expect(result.status).toBe(0);

    const started = readFileSync(`${runtime.pm2LogPath}.start-path`, "utf8").trim().split("\n");
    expect(started).toHaveLength(1);
    const entries = started[0]!.split(delimiter);
    expect(entries).toContain("/opt/login-only/bin");
    // Appended: the caller's own directories still come first.
    const fakeBinDir = join(dirname(runtime.pm2LogPath), "bin");
    expect(entries.indexOf("/opt/login-only/bin")).toBeGreaterThan(entries.indexOf(fakeBinDir));
    expect(runtime.env.PATH?.split(delimiter)).not.toContain("/opt/login-only/bin");
  }, 20_000);

  it("refuses a Bun-name collision before deleting the existing channel runner", () => {
    const runtime = createFakeChannelsRuntime("ravi-channels-collision-", ONLINE_CHANNELS_ENTRY);
    const packageRoot = resolve(dirname(runtime.bundlePath), "../..");
    writeFileSync(join(packageRoot, basename(process.execPath)), "conflicting package file");
    const result = spawnSync("bun", ["src/cli/index.ts", "channels", "restart", "--json"], {
      cwd: process.cwd(),
      encoding: "utf8",
      env: runtime.env,
    });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain("shadows the selected Bun executable");
    expect(readFileSync(runtime.pm2LogPath, "utf8")).not.toContain("delete ");
  }, 20_000);

  it("bounces a PM2-online runner whose health probe times out instead of reporting already_running", async () => {
    const runtime = createFakeChannelsRuntime("ravi-channels-start-stale-", ONLINE_CHANNELS_ENTRY);
    const server = startSilentNatsServer();
    // The CLI closes its lazy NATS connection on the audit path; with audit
    // suppressed the probe connection would keep the process alive.
    const { RAVI_SUPPRESS_AUDIT_EVENTS: _suppressAudit, ...env } = runtime.env;
    try {
      pinFixtureNats(env.RAVI_STATE_DIR!, `nats://127.0.0.1:${server.port}`);
      const result = await runChannelsCli(["start", "--json"], {
        ...env,
        NATS_URL: `nats://127.0.0.1:${server.port}`,
      });
      const pm2Log = readFileSync(runtime.pm2LogPath, "utf8");

      expect(result.status).toBe(0);
      expect(preparedThreadStateTables(runtime.env.RAVI_STATE_DIR!)).toEqual([
        "thread_schema_fence",
        "thread_schema_write_lease",
      ]);
      expect(JSON.parse(result.stdout)).toMatchObject({
        action: "start",
        changed: true,
        reason: "stale_timeout",
        previousPid: 5661,
        pm2Status: 0,
      });
      expect(pm2Log).toContain("delete ravi-channels");
      expect(pm2Log).toContain(buildChannelsPm2StartArgs({ bundlePath: realpathSync(runtime.bundlePath) }).join(" "));
      expect(pm2Log).toContain("save --force");
    } finally {
      server.stop(true);
    }
  }, 20_000);

  it("refuses to report a PM2-online runner as running when NATS cannot confirm its health", async () => {
    const runtime = createFakeChannelsRuntime("ravi-channels-start-unconfirmed-", ONLINE_CHANNELS_ENTRY);
    const closed = listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const closedPort = closed.port;
    closed.stop(true);
    pinFixtureNats(runtime.env.RAVI_STATE_DIR!, `nats://127.0.0.1:${closedPort}`);

    const result = await runChannelsCli(["start", "--json"], {
      ...runtime.env,
      NATS_URL: `nats://127.0.0.1:${closedPort}`,
    });
    const pm2Log = readFileSync(runtime.pm2LogPath, "utf8");

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain("health could not be confirmed (nats_unavailable)");
    expect(pm2Log).not.toContain("delete ravi-channels");
    expect(pm2Log).not.toContain("start ");
  }, 20_000);
});

describe("channels config commands", () => {
  it("creates and updates native channel config without instances", () => {
    const commands = new ChannelsCommands();

    const created = commands.create("ravi-rbbt-slack", "slack", undefined, true);

    expect(created.channel).toMatchObject({
      name: "ravi-rbbt-slack",
      provider: "slack",
      enabled: true,
    });
    expect(dbGetChannel("ravi-rbbt-slack")).toMatchObject({
      name: "ravi-rbbt-slack",
      provider: "slack",
      enabled: true,
    });

    const updated = commands.set("ravi-rbbt-slack", "enabled", "false", true);

    expect(updated.channel.enabled).toBe(false);
    expect(commands.show("ravi-rbbt-slack", true).enabled).toBe(false);
    expect(commands.list("slack", true)).toMatchObject({
      total: 1,
      channels: [
        {
          name: "ravi-rbbt-slack",
          provider: "slack",
          enabled: false,
        },
      ],
    });
  });

  it("declares the mode_since stamp in the return contract of show, so the gateway does not strip or reject it", () => {
    const commands = new ChannelsCommands();
    commands.create("ravi-wa", "whatsapp", undefined, true, "shadow");

    const stamped = commands.show("ravi-wa", true);
    expect(typeof stamped.modeSince).toBe("number");
    expect(channelConfigReturnSchema.safeParse(stamped).success).toBe(true);
    // The stamp moves with the mode and the handover reads it, so the contract has to carry it through `set` too.
    dbSaveShadowVerdict({ account: "ravi-wa", passed: true, reportJson: "{}", generatedAt: 1 });
    const switched = commands.set("ravi-wa", "mode", "active", true).channel;
    expect(channelConfigReturnSchema.safeParse(switched).success).toBe(true);
    expect(switched.modeSince).toBeGreaterThanOrEqual(stamped.modeSince as number);
  });

  it("forces a switch to active without a verdict only with --force and --execute, and says so", () => {
    const commands = new ChannelsCommands();
    commands.create("ravi-wa-force", "whatsapp", undefined, true, "shadow");

    // Without --execute the force only previews: nothing is written.
    expect(() => commands.set("ravi-wa-force", "mode", "active", true, true)).toThrow("Dry-run");
    expect(dbGetChannel("ravi-wa-force")?.mode).toBe("shadow");
    // Without --force the gate still refuses, even with --execute.
    expect(() => commands.set("ravi-wa-force", "mode", "active", true, false, true)).toThrow("no shadow report yet");
    expect(dbGetChannel("ravi-wa-force")?.mode).toBe("shadow");

    const forced = commands.set("ravi-wa-force", "mode", "active", true, true, true);
    expect(forced).toMatchObject({ status: "updated", forced: true });
    expect(forced.channel.mode).toBe("active");

    // Creating a row straight to active is gated the same way.
    expect(() => commands.create("ravi-wa-new", "whatsapp", undefined, true, "active")).toThrow("no shadow report yet");
    expect(dbGetChannel("ravi-wa-new")).toBeNull();
    const created = commands.create("ravi-wa-new", "whatsapp", undefined, true, "active", true, true);
    expect(created).toMatchObject({ status: "created", forced: true });
    expect(dbGetChannel("ravi-wa-new")?.mode).toBe("active");

    // A normal, passing switch is not marked as forced.
    commands.create("ravi-wa-ok", "whatsapp", undefined, true, "shadow");
    dbSaveShadowVerdict({ account: "ravi-wa-ok", passed: true, reportJson: "{}", generatedAt: 1 });
    expect(commands.set("ravi-wa-ok", "mode", "active", true)).not.toHaveProperty("forced");
  });

  it("creates a channel in shadow mode, switches its mode, and shows the mode", () => {
    const commands = new ChannelsCommands();

    const created = commands.create("ravi-wa", "whatsapp", undefined, true, "shadow");
    expect(created.channel).toMatchObject({ name: "ravi-wa", provider: "whatsapp", mode: "shadow" });
    expect(dbGetChannel("ravi-wa")?.mode).toBe("shadow");
    expect(commands.show("ravi-wa", true).mode).toBe("shadow");

    // A plain create does not flip a stored shadow row back to active.
    expect(commands.create("ravi-wa", "whatsapp", undefined, true).channel.mode).toBe("shadow");

    // shadow -> active is gated by the last shadow verdict: none, or one that did not pass, refuses it.
    expect(() => commands.set("ravi-wa", "mode", "active", true)).toThrow("no shadow report yet");
    dbSaveShadowVerdict({ account: "ravi-wa", passed: false, reportJson: "{}", generatedAt: 1 });
    expect(() => commands.set("ravi-wa", "mode", "active", true)).toThrow("did not pass");
    expect(dbGetChannel("ravi-wa")?.mode).toBe("shadow");
    dbSaveShadowVerdict({ account: "ravi-wa", passed: true, reportJson: "{}", generatedAt: 2 });
    expect(commands.set("ravi-wa", "mode", "active", true).channel.mode).toBe("active");
    expect(commands.set("ravi-wa", "mode", "Shadow", true).channel.mode).toBe("shadow");
    expect(dbGetChannel("ravi-wa")?.mode).toBe("shadow");

    expect(commands.create("ravi-slack-default", "slack", undefined, true).channel.mode).toBe("active");

    expect(() => commands.set("ravi-wa", "mode", "paused", true)).toThrow('Invalid mode "paused"');
    expect(() => commands.set("ravi-wa", "mode", "-", true)).toThrow("mode cannot be cleared");
    expect(() => commands.create("ravi-bad", "whatsapp", undefined, true, "paused")).toThrow('Invalid mode "paused"');
    expect(dbGetChannel("ravi-bad")).toBeNull();
    expect(dbGetChannel("ravi-wa")?.mode).toBe("shadow");
  });

  it("creates a channel without --mode in the provider's default: shadow for whatsapp, active for slack", () => {
    const commands = new ChannelsCommands();

    // The mistake this guards: `channels create luis --provider whatsapp` with no --mode must not take the account
    // away from the reference path.
    expect(commands.create("ravi-wa-bare", "whatsapp", undefined, true).channel.mode).toBe("shadow");
    expect(commands.create("ravi-slack-bare", "slack", undefined, true).channel.mode).toBe("active");

    // Operator opt-in still works once the shadow verdict passed, and a deleted row recreated without --mode does not inherit the old mode.
    expect(() => commands.create("ravi-wa-bare", "whatsapp", undefined, true, "active")).toThrow(
      "no shadow report yet",
    );
    dbSaveShadowVerdict({ account: "ravi-wa-bare", passed: true, reportJson: "{}", generatedAt: 1 });
    expect(commands.create("ravi-wa-bare", "whatsapp", undefined, true, "active").channel.mode).toBe("active");
    dbDeleteChannel("ravi-wa-bare");
    expect(commands.create("ravi-wa-bare", "whatsapp", undefined, true).channel.mode).toBe("shadow");
  });

  it("keeps an account's default agent and policies on the line, beside the dispatcher flags", () => {
    const commands = new ChannelsCommands();
    commands.create("acct", "whatsapp", undefined, true);
    commands.set("acct", "defaults", '{"neutralDispatch":true}', true);

    commands.set("acct", "agent", "main", true);
    const set = commands.set("acct", "dmPolicy", "closed", true);

    expect(set.channel.defaults).toEqual({ neutralDispatch: true, account: { agent: "main", dmPolicy: "closed" } });

    const cleared = commands.set("acct", "dmPolicy", "-", true);
    expect(cleared.channel.defaults).toEqual({ neutralDispatch: true, account: { agent: "main" } });
  });

  it("keeps the account config when a flag is switched through the whole-object defaults setter", () => {
    const commands = new ChannelsCommands();
    commands.create("acct", "whatsapp", undefined, true);
    commands.set("acct", "agent", "main", true);
    commands.set("acct", "dmPolicy", "closed", true);

    // A JSON without `account` replaces the flags and keeps the agent and the closed policy.
    const flagged = commands.set("acct", "defaults", '{"neutralDispatch":false}', true);
    expect(flagged.channel.defaults).toEqual({
      neutralDispatch: false,
      account: { agent: "main", dmPolicy: "closed" },
    });

    // An `account` the JSON carries is the operator's explicit word and wins.
    const explicit = commands.set("acct", "defaults", '{"account":{"agent":"main"}}', true);
    expect(explicit.channel.defaults).toEqual({ account: { agent: "main" } });

    // `-` is the one way to wipe everything, the account config included.
    const cleared = commands.set("acct", "defaults", "-", true);
    expect(cleared.channel.defaults ?? null).toBeNull();
  });

  it("refuses an unknown agent and a policy outside its set, and writes nothing", () => {
    const commands = new ChannelsCommands();
    commands.create("acct", "whatsapp", undefined, true);

    expect(() => commands.set("acct", "agent", "no-such-agent", true)).toThrow(/Agent not found/);
    expect(() => commands.set("acct", "groupPolicy", "everyone", true)).toThrow(/open, allowlist, closed/);
    expect(dbGetChannel("acct")?.defaults ?? null).toBeNull();
  });

  it("stores provider defaults on channel config", () => {
    const commands = new ChannelsCommands();

    commands.create("ravi-rbbt-slack", "slack", undefined, true);
    const updated = commands.set("ravi-rbbt-slack", "defaults", '{"subscriptionScope":"chat_and_thread"}', true);

    expect(updated.channel.defaults).toEqual({ subscriptionScope: "chat_and_thread" });
    expect(dbGetChannel("ravi-rbbt-slack")?.defaults).toEqual({ subscriptionScope: "chat_and_thread" });
  });
});

// Manual v2 agent-first contract for the CONFIG commands only (create/set are
// declared unbraked reversible writes; start/stop/restart/run/logs stay
// process infrastructure outside this contract).
describe("channels config contract", () => {
  it("show on an unknown channel exits 1 with CHANNEL_NOT_FOUND and suggestions from local config names", async () => {
    const commands = new ChannelsCommands();
    await silenced(() => commands.create("ravi-rbbt-slack", "slack", undefined, true));

    const error = await expectContractError(() => commands.show("rbbt-slack", true), "CHANNEL_NOT_FOUND", 1);

    expect(error.details.suggestions).toContain("ravi-rbbt-slack");
    expect(error.details.suggestedAction).toContain("ravi channels list");
    expect(error.details.cause).toContain("local Ravi config store");
    expect(error.details.context).toMatchObject({
      operation: "channels show",
      provider: "ravi",
      code: "LOCAL_CHANNEL_CONFIG_NOT_FOUND",
    });
  });

  it("set on an unknown channel exits 1 with CHANNEL_NOT_FOUND and does not write", async () => {
    const commands = new ChannelsCommands();
    await expectContractError(() => commands.set("ghost", "enabled", "false", true), "CHANNEL_NOT_FOUND", 1);

    expect(dbGetChannel("ghost")).toBeNull();
  });

  it("create with an unknown credential connection exits 1 with CREDENTIAL_CONNECTION_NOT_FOUND and does not write", async () => {
    const commands = new ChannelsCommands();
    const error = await expectContractError(
      () => commands.create("ravi-rbbt-slack", "slack", "missing-connection", true),
      "CREDENTIAL_CONNECTION_NOT_FOUND",
      1,
    );

    expect(error.details.suggestedAction).toContain("ravi credentials connections add");
    expect(dbGetChannel("ravi-rbbt-slack")).toBeNull();
  });

  it("list --fields narrows each channel to the requested fields", async () => {
    const commands = new ChannelsCommands();
    await silenced(() => commands.create("ravi-rbbt-slack", "slack", undefined, true));
    await silenced(() => commands.create("hana-slack", "slack", undefined, true));

    const payload = await silenced(() => commands.list(undefined, true, undefined, undefined, "name,provider"));

    expect(payload.items).toHaveLength(2);
    for (const item of payload.items as unknown as Array<Record<string, unknown>>) {
      expect(Object.keys(item).sort()).toEqual(["name", "provider"]);
    }
  });
});

async function silenced<T>(run: () => Promise<T> | T): Promise<T> {
  const originalLog = console.log;
  const originalError = console.error;
  console.log = () => {};
  console.error = () => {};
  try {
    return await run();
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

async function expectContractError(
  run: () => Promise<unknown> | unknown,
  code: string,
  exitCode: number,
): Promise<InstanceType<typeof ContractError>> {
  let caught: unknown;
  await silenced(async () => {
    try {
      await run();
    } catch (error) {
      caught = error;
    }
  });
  expect(caught).toBeInstanceOf(ContractError);
  const contractError = caught as InstanceType<typeof ContractError>;
  expect(contractError.code).toBe(code);
  expect(contractError.exitCode).toBe(exitCode);
  return contractError;
}

function liveRunnerStatus(adapterStatus: ChannelRunnerRuntimeStatus["adapters"][number]["status"] = "connected") {
  return createChannelRunnerHealthSnapshot(
    {
      running: true,
      startedAt: 1_721_563_200_000,
      pid: 4242,
      outbound: {
        stream: "CHANNEL_OUTBOUND",
        consumer: "ravi-channels-outbound",
        enabled: true,
        infrastructureReady: true,
        consuming: true,
      },
      adapters: [
        {
          id: "slack:hana-slack",
          channelId: "slack",
          status: adapterStatus,
          reconnectCount: adapterStatus === "reconnecting" ? 1 : 0,
        },
      ],
    },
    1_721_563_203_000,
  );
}

const ONLINE_CHANNELS_PROCESS = {
  name: "ravi-channels",
  pm_id: 2,
  pid: 4242,
  status: "online",
  cpu: 0,
  memory: 64 * 1024 * 1024,
};

describe("channels live status", () => {
  it("reports code and env staleness even while the runner answers healthy", async () => {
    const startedAt = 1_721_563_200_000;
    const cwd = join(stateDir!, "runtime");
    const bundlePath = join(cwd, "dist/bundle/index.js");
    mkdirSync(join(cwd, "dist/bundle"), { recursive: true });
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "ravi.bot", version: "disk-version" }));
    writeFileSync(bundlePath, "// newly installed code");
    writeFileSync(join(stateDir!, ".env"), "EXAMPLE_KEY=secret-fixture\n");
    for (const path of [bundlePath, join(stateDir!, ".env")]) {
      utimesSync(path, new Date(startedAt + 1_000), new Date(startedAt + 1_000));
    }
    process.env.RAVI_BUNDLE = bundlePath;
    const payload = await buildChannelsLiveStatusJson({
      pm2Available: true,
      processes: [
        { ...ONLINE_CHANNELS_PROCESS, cwd, execPath: "/usr/bin/bun", args: [bundlePath, "channels", "run"], startedAt },
      ],
      probe: async () => ({ reachable: true, snapshot: liveRunnerStatus() }),
    });
    expect(payload).toMatchObject({
      channels: {
        runningVersion: null,
        diskVersion: "disk-version",
        startedAt,
        stale: true,
        codeStale: true,
        envStale: true,
      },
      runtime: { alignment: "drifted" },
      health: { status: "ready", reachable: true },
    });
    expect((payload.warnings as string[]).join("\n")).toContain("ravi channels restart");
    expect(JSON.stringify(payload)).not.toContain("secret-fixture");
  });

  /** A package installed in place, as `bun add -g` leaves it: what is on disk is the newest release. */
  function installedPackage(version: string) {
    const cwd = join(stateDir!, "installed");
    const bundlePath = join(cwd, "dist/bundle/index.js");
    mkdirSync(join(cwd, "dist/bundle"), { recursive: true });
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "ravi.bot", version }));
    writeFileSync(bundlePath, "// installed code");
    return { cwd, bundlePath };
  }

  /** The processes as PM2 lists them, each with the boot receipt its own bundle wrote for its PID and start time. */
  function bootedProcesses(bundlePath: string, cwd: string, versions: { daemon: string; runner: string }) {
    const startedAt = 1_721_563_200_000;
    const daemon = {
      name: "ravi",
      pm_id: 1,
      pid: 1234,
      status: "online",
      cpu: 0,
      memory: 0,
      cwd,
      execPath: bundlePath,
      args: ["daemon", "run"],
      startedAt,
    };
    const runner = {
      ...ONLINE_CHANNELS_PROCESS,
      cwd,
      execPath: "/usr/bin/bun",
      args: [bundlePath, "channels", "run"],
      startedAt,
    };
    for (const [entry, name, runningVersion] of [
      [daemon, "ravi", versions.daemon],
      [runner, "ravi-channels", versions.runner],
    ] as const) {
      writeRuntimeBootReceipt({
        schemaVersion: 1,
        name,
        pid: entry.pid,
        startedAt,
        bundlePath,
        runningVersion,
        bundle: null,
        envFile: join(stateDir!, ".env"),
        env: null,
        capturedAt: startedAt + 100,
      });
    }
    return [daemon, runner];
  }

  it("reports a runner on another release than its daemon as degraded while its sockets stay healthy", async () => {
    // 2026-11-19: `bun add -g` replaced the package, the daemon restarted onto 3.261119.9, the runner kept running 3.261119.6.
    const { cwd, bundlePath } = installedPackage("3.261119.9");
    const processes = bootedProcesses(bundlePath, cwd, { daemon: "3.261119.9", runner: "3.261119.6" });

    const payload = await buildChannelsLiveStatusJson({
      pm2Available: true,
      processes,
      probe: async () => ({ reachable: true, snapshot: liveRunnerStatus() }),
      now: () => 1_721_563_204_000,
    });

    expect(payload).toMatchObject({
      channels: { runningVersion: "3.261119.6", diskVersion: "3.261119.9" },
      health: { status: "degraded", reachable: true, reason: "release_drift" },
    });
    expect(payload.warnings as string[]).toContain(
      "ravi-channels runs 3.261119.6 but the daemon runs 3.261119.9: the state guard refuses a runner on another release, so replies stay queued while PM2 still reports it online. Run: ravi channels restart",
    );
  });

  it("keeps a runner on its daemon's release ready, and names no release problem", async () => {
    const { cwd, bundlePath } = installedPackage("3.261119.9");
    const processes = bootedProcesses(bundlePath, cwd, { daemon: "3.261119.9", runner: "3.261119.9" });

    const payload = await buildChannelsLiveStatusJson({
      pm2Available: true,
      processes,
      probe: async () => ({ reachable: true, snapshot: liveRunnerStatus() }),
    });

    expect(payload).toMatchObject({ health: { status: "ready", reachable: true } });
    expect((payload.health as Record<string, unknown>).reason).toBeUndefined();
    expect((payload.warnings as string[]).join("\n")).not.toContain("state guard");
  });

  it("reports a runner that says its state guard refuses it as degraded, even on matching releases", async () => {
    const { cwd, bundlePath } = installedPackage("3.261119.9");
    const processes = bootedProcesses(bundlePath, cwd, { daemon: "3.261119.9", runner: "3.261119.9" });
    const refused = createChannelRunnerHealthSnapshot({
      ...liveRunnerStatus(),
      adapters: [...liveRunnerStatus().adapters, runnerReleaseGuardAdapter()],
    });

    const payload = await buildChannelsLiveStatusJson({
      pm2Available: true,
      processes,
      probe: async () => ({ reachable: true, snapshot: refused }),
    });

    expect(payload).toMatchObject({ health: { status: "degraded", reachable: true, reason: "state_refused" } });
    expect(payload.warnings as string[]).toContain(
      'ravi-channels is refused by its state guard (runner 3.261119.9, daemon 3.261119.9): state is not prepared for its release, so replies stay queued. Run: ravi daemon restart -m "prepare state"',
    );
    // The runner's report alone already makes an older reader degrade: it is a plain degraded adapter.
    expect(classifyChannelRunnerHealth(refused)).toBe("degraded");
  });

  it("separates PM2 process liveness from runner and Slack readiness", async () => {
    const snapshot = liveRunnerStatus();
    const probe = mock(async () => ({ reachable: true as const, snapshot }));

    const payload = await buildChannelsLiveStatusJson({
      pm2Available: true,
      processes: [ONLINE_CHANNELS_PROCESS],
      probe,
      now: () => 1_721_563_204_000,
    });

    expect(payload).toMatchObject({
      channels: { running: true, status: "online", pid: 4242 },
      health: { status: "ready", reachable: true, checkedAt: 1_721_563_204_000 },
      runner: snapshot,
    });
    expect(probe).toHaveBeenCalledWith({ pid: 4242 });
  });

  it("reports a connected process without a health reply as unreachable", async () => {
    const payload = await buildChannelsLiveStatusJson({
      pm2Available: true,
      processes: [ONLINE_CHANNELS_PROCESS],
      probe: async () => ({ reachable: false, reason: "timeout" }),
      now: () => 1_721_563_204_000,
    });

    expect(payload).toMatchObject({
      channels: { running: true, status: "online" },
      health: { status: "unreachable", reachable: false, reason: "timeout" },
      runner: null,
    });
  });

  it("says what unreachable means: no answer in N ms from a live PID, or nobody listening (WA-8)", async () => {
    const busy = await buildChannelsLiveStatusJson({
      pm2Available: true,
      processes: [ONLINE_CHANNELS_PROCESS],
      probe: async () => ({ reachable: false, reason: "timeout", waitedMs: 6_500, attempts: 2 }),
      now: () => 1_721_563_204_000,
    });
    expect(busy).toMatchObject({
      health: { status: "unreachable", reason: "timeout", waitedMs: 6_500, attempts: 2 },
    });
    expect((busy.health as { detail: string }).detail).toContain("no answer in 6500 ms (2 attempts)");
    expect((busy.health as { detail: string }).detail).toContain("PM2 shows online");

    const gone = await buildChannelsLiveStatusJson({
      pm2Available: true,
      processes: [ONLINE_CHANNELS_PROCESS],
      probe: async () => ({ reachable: false, reason: "no_responders", waitedMs: 3, attempts: 1 }),
      now: () => 1_721_563_204_000,
    });
    expect((gone.health as { detail: string }).detail).toContain("nothing listens");
  });

  it("retries against a new PM2 PID when the runner restarts during the probe", async () => {
    const restartedSnapshot = createChannelRunnerHealthSnapshot({
      ...liveRunnerStatus(),
      pid: 4343,
    });
    const probe = mock(async ({ pid }: { pid: number }) =>
      pid === 4242
        ? ({ reachable: false, reason: "no_responders" } as const)
        : ({ reachable: true, snapshot: restartedSnapshot } as const),
    );
    const refreshProcesses = mock(() => [{ ...ONLINE_CHANNELS_PROCESS, pid: 4343 }]);

    const payload = await buildChannelsLiveStatusJson({
      pm2Available: true,
      processes: [ONLINE_CHANNELS_PROCESS],
      refreshProcesses,
      probe,
      now: () => 1_721_563_204_000,
    });

    expect(payload).toMatchObject({
      channels: { pid: 4343, status: "online" },
      health: { status: "ready", reachable: true },
      runner: { pid: 4343 },
    });
    expect(probe.mock.calls.map((call) => call[0].pid)).toEqual([4242, 4343]);
    expect(refreshProcesses).toHaveBeenCalledTimes(1);
  });

  it("does not run a live probe when the PM2 runner is stopped", async () => {
    const probe = mock(async () => ({ reachable: true as const, snapshot: liveRunnerStatus() }));
    const payload = await buildChannelsLiveStatusJson({
      pm2Available: true,
      processes: [{ ...ONLINE_CHANNELS_PROCESS, status: "stopped", pid: 0 }],
      probe,
      now: () => 1_721_563_204_000,
    });

    expect(payload).toMatchObject({
      health: { status: "stopped", reachable: false, reason: "not_running" },
      runner: null,
    });
    expect(probe).not.toHaveBeenCalled();
  });

  it("classifies adapter recovery and failure independently from PM2", () => {
    expect(classifyChannelRunnerHealth(liveRunnerStatus("reconnecting"))).toBe("starting");
    expect(classifyChannelRunnerHealth(liveRunnerStatus("failed"))).toBe("degraded");
  });

  it("classifies outbound consumer loop errors as degraded", () => {
    const snapshot = createChannelRunnerHealthSnapshot({
      ...liveRunnerStatus(),
      outbound: {
        ...liveRunnerStatus().outbound,
        lastError: {
          phase: "consume_loop",
          message: "JetStream consumer unavailable",
          at: 1_721_563_204_000,
        },
      },
    });

    expect(classifyChannelRunnerHealth(snapshot)).toBe("degraded");
  });

  it("classifies native publish outbox failures as degraded", () => {
    const snapshot = createChannelRunnerHealthSnapshot({
      ...liveRunnerStatus(),
      outbound: {
        ...liveRunnerStatus().outbound,
        publishOutbox: {
          pendingCount: 1,
          nextAttemptAt: 1_721_563_234_000,
          lastError: {
            message: "503 no space left on device",
            at: 1_721_563_204_000,
          },
        },
      },
    });

    expect(classifyChannelRunnerHealth(snapshot)).toBe("degraded");
  });
});

describe("channels runner runtime target parity", () => {
  it("accepts the daemon-authoritative bundle", () => {
    const root = mkdtempSync(join(tmpdir(), "ravi-channels-target-"));
    tempDirs.push(root);
    const bundlePath = join(root, "dist", "bundle", "index.js");
    mkdirSync(join(bundlePath, ".."), { recursive: true });
    writeFileSync(bundlePath, "", "utf8");

    const validation = validateChannelRunnerRuntimeTarget(
      { bundlePath, cwd: root },
      {
        inspectRuntimeTarget: () =>
          ({
            daemon: {
              online: true,
              execPath: bundlePath,
              cwd: root,
              matchesCli: true,
            },
          }) as never,
      },
    );

    expect(validation).toEqual({ ok: true });
  });

  it("rejects a channel runner bundle that diverges from the live daemon", () => {
    const root = mkdtempSync(join(tmpdir(), "ravi-channels-target-mismatch-"));
    tempDirs.push(root);
    const daemonBundle = join(root, "daemon", "dist", "bundle", "index.js");
    const targetBundle = join(root, "stale", "dist", "bundle", "index.js");
    mkdirSync(join(daemonBundle, ".."), { recursive: true });
    mkdirSync(join(targetBundle, ".."), { recursive: true });
    writeFileSync(daemonBundle, "", "utf8");
    writeFileSync(targetBundle, "", "utf8");

    const validation = validateChannelRunnerRuntimeTarget(
      { bundlePath: targetBundle, cwd: join(root, "stale") },
      {
        inspectRuntimeTarget: () =>
          ({
            daemon: {
              online: true,
              execPath: daemonBundle,
              cwd: join(root, "daemon"),
              matchesCli: false,
            },
          }) as never,
      },
    );

    expect(validation).toMatchObject({
      ok: false,
      targetBundle: realpathSync(targetBundle).toLowerCase(),
      daemonBundle: realpathSync(daemonBundle).toLowerCase(),
    });
    if (!validation.ok) {
      expect(validation.message).toContain("Refusing to start channel runner");
    }
  });
});

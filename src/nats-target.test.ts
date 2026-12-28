import { spawn as bunSpawn, file } from "bun";
import { expect, it } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  realpathSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { connect } from "nats";
import { pinFixtureNats } from "./test/nats-fixture.js";
import { NATS_FIXTURE_FILE, isFixtureBroker, natsTargetOptions } from "./nats-target.js";
import { withReviewSandbox, type ReviewEnv } from "./test/review-sandbox.js";

async function child(env: Record<string, string>, ...args: string[]) {
  const proc = bunSpawn([process.execPath, "--no-env-file", ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => proc.kill(), 15_000);
  try {
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(code, err).toBe(0);
    return out;
  } finally {
    clearTimeout(timer);
  }
}

// The fixture target and the tools checkout are siblings or disjoint. Never forward the test runner's environment.
function runnerEnv({ HOME, TMPDIR, PATH, NATS_SERVER_BIN }: ReviewEnv) {
  return { HOME, TMPDIR, PATH, NATS_SERVER_BIN, NODE_ENV: "test" };
}

function targetGit(outer: ReviewEnv, cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, env: runnerEnv(outer), encoding: "utf8" }).trim();
}

function launchArgs(target: string, sha: string, ...args: string[]) {
  return [
    "--preload",
    "./src/test/review-preload.ts",
    "scripts/review-test.ts",
    "--target",
    target,
    "--sha",
    sha,
    ...args,
  ];
}

function syntheticTarget(outer: ReviewEnv, files: Record<string, string>) {
  const target = join(outer.TMPDIR, "target");
  mkdirSync(target);
  for (const [name, code] of Object.entries(files)) {
    mkdirSync(dirname(join(target, name)), { recursive: true });
    writeFileSync(join(target, name), code);
  }
  const git = (...args: string[]) => targetGit(outer, target, ...args);
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
  const sha = git("rev-parse", "HEAD");
  return { target, sha, command: (...args: string[]) => launchArgs(target, sha, ...args) };
}

function helperCommand(outer: ReviewEnv, path: string) {
  const { command } = syntheticTarget(outer, { "helper.ts": readFileSync(path, "utf8") });
  return [process.execPath, "--no-env-file", ...command("helper", "helper.ts")];
}

for (const mode of ["test", "cli", "helper"]) {
  it(`runs ${mode} from the pinned target with its own live JetStream and trusted tools`, async () => {
    await withReviewSandbox(async (outer) => {
      const marker = join(outer.TMPDIR, "result");
      const entry = mode === "cli" ? "src/cli/index.ts" : mode === "test" ? "probe.test.ts" : "probe.ts";
      const probe = `
        import { readFileSync, writeFileSync } from "node:fs";
        import { connect } from "nats";
        async function probe() {
          const { RAVI_STATE_DIR: state, NATS_URL: url } = process.env;
          if (readFileSync(state + "/.fixture-nats-url", "utf8") !== url || url === ${JSON.stringify(outer.NATS_URL)}) throw Error("wrong broker");
          const nc = await connect({ servers: url, ignoreClusterUpdates: true, reconnect: false });
          try {
            await nc.jetstreamManager();
            writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ state, cwd: process.cwd(), arg: process.argv.at(-1) }));
          } finally { await nc.close(); }
        }
        ${mode === "test" ? 'import { it } from "bun:test"; it("probe", probe);' : "await probe();"}
      `;
      const { target, command } = syntheticTarget(outer, {
        [entry]: probe,
        "bunfig.toml": 'preload = ["./wrong.ts"]\n[test]\npreload = ["./wrong.ts"]',
        "wrong.ts": 'throw Error("loaded target tooling")',
      });
      symlinkSync(join(import.meta.dir, "../node_modules"), join(outer.TMPDIR, "node_modules"));
      const args = mode === "cli" ? ["fixture"] : mode === "test" ? [entry] : [entry, "fixture"];
      await child(runnerEnv(outer), ...command(mode, ...args));
      const result = JSON.parse(readFileSync(marker, "utf8"));
      expect(result.cwd).toBe(realpathSync(target));
      if (mode !== "test") expect(result.arg).toBe("fixture");
      expect(result.state).not.toBe(outer.RAVI_STATE_DIR);
      expect(existsSync(result.state)).toBe(false);
    });
  }, 25_000);
}

it("refuses missing preload, inherited context, wrong SHA, overlapping tools and dirty targets before entry", async () => {
  await withReviewSandbox(async (outer) => {
    const marker = join(outer.TMPDIR, "entry");
    const { target, sha, command } = syntheticTarget(outer, {
      "probe.ts": `await Bun.write(${JSON.stringify(marker)}, "ran")`,
    });
    const args = command("helper", "probe.ts");
    function refused(argv: string[], reason: string, extra = {}) {
      const result = spawnSync(process.execPath, ["--no-env-file", ...argv], {
        env: { ...runnerEnv(outer), ...extra },
        encoding: "utf8",
        timeout: 10000,
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(reason);
      expect(result.stderr).not.toContain("synthetic-turn");
      expect(existsSync(marker)).toBe(false);
    }
    refused(args.slice(2), "REVIEW_PRELOAD_REQUIRED");
    for (const value of ["", "synthetic-turn"]) {
      refused(args, "REVIEW_CONTEXT_REFUSED", { RAVI_CONTEXT_KEY: value });
    }
    for (const key of ["RAVI_SUPPRESS_AUDIT_EVENTS", "RAVI_GATEWAY_URL", "REVIEW_CANARY"]) {
      refused(args, "REVIEW_CONTEXT_REFUSED", { [key]: "synthetic-turn" });
    }
    refused(launchArgs(target, "0".repeat(40), "helper", "probe.ts"), "REVIEW_TARGET_REFUSED");
    refused(
      launchArgs(
        process.cwd(),
        targetGit(outer, process.cwd(), "rev-parse", "HEAD"),
        "helper",
        "scripts/review-test.ts",
      ),
      "REVIEW_TARGET_REFUSED",
    );
    refused(launchArgs(target, sha, "helper", "../probe.ts"), "REVIEW_TARGET_REFUSED");
    writeFileSync(join(target, "probe.ts"), 'throw Error("dirty")');
    refused(args, "REVIEW_TARGET_REFUSED");
  });
}, 25_000);

async function observe(env: ReviewEnv) {
  const nc = await connect({ servers: env.NATS_URL, reconnect: false, ignoreClusterUpdates: true });
  try {
    const manager = await nc.jetstreamManager();
    await manager.streams.add({ name: "REVIEW", subjects: ["ravi.>"] });
    return {
      async subjects() {
        const { state } = await manager.streams.info("REVIEW");
        const subjects: string[] = [];
        for (let seq = 1; seq <= state.messages; seq++) {
          subjects.push((await manager.streams.getMessage("REVIEW", { seq })).subject);
        }
        return subjects;
      },
      close: () => nc.close(),
    };
  } catch (cause) {
    await nc.close();
    throw cause;
  }
}

it("keeps installed defaults and custom servers unchanged outside tests", () => {
  for (const servers of ["nats://127.0.0.1:4222", "tls://broker.invalid:4443"]) {
    expect(natsTargetOptions(servers, true, {})).toEqual({ servers });
    expect(() => natsTargetOptions(servers, true, { NODE_ENV: "test" })).toThrow("NATS_ISOLATION_REQUIRED");
  }
});

it("starts helpers and their children with a fresh broker and no ambient runtime or audit override", async () => {
  await withReviewSandbox(async (outer) => {
    const helper = join(outer.TMPDIR, "probe.ts");
    writeFileSync(
      helper,
      `
      import { spawnSync } from "bun";
      const probe = spawnSync(["bun", "--no-env-file", "-e", 'const { HOME, RAVI_STATE_DIR, NATS_URL, RAVI_SUPPRESS_AUDIT_EVENTS, RAVI_GATEWAY_URL, REVIEW_CANARY } = process.env; console.log(JSON.stringify({ HOME, RAVI_STATE_DIR, NATS_URL, RAVI_SUPPRESS_AUDIT_EVENTS, RAVI_GATEWAY_URL, REVIEW_CANARY }))']);
      if (probe.exitCode !== 0) throw Error("child failed");
      const env = JSON.parse(probe.stdout.toString());
      console.log(JSON.stringify({
        home: env.HOME, state: env.RAVI_STATE_DIR, broker: env.NATS_URL,
        clean: !env.RAVI_SUPPRESS_AUDIT_EVENTS && !env.RAVI_GATEWAY_URL && !env.REVIEW_CANARY,
        pinned: (await Bun.file(env.RAVI_STATE_DIR + "/.fixture-nats-url").text()) === env.NATS_URL,
      }));
    `,
    );
    const { command } = syntheticTarget(outer, { "probe.ts": readFileSync(helper, "utf8") });
    const probe = JSON.parse(await child(runnerEnv(outer), ...command("helper", "probe.ts")));
    expect(probe).toMatchObject({ clean: true, pinned: true });
    expect(probe.home).not.toBe(outer.HOME);
    expect(probe.state).not.toBe(outer.RAVI_STATE_DIR);
    expect(probe.broker).not.toBe(outer.NATS_URL);
    expect(await file(join(probe.state, ".fixture-nats-url")).exists()).toBe(false);
  });
}, 20_000);

it("does not start the helper if the broker cannot start", async () => {
  await withReviewSandbox(async (fixture) => {
    const marker = join(fixture.TMPDIR, "started");
    const helper = join(fixture.TMPDIR, "helper.ts");
    writeFileSync(helper, `await Bun.write(${JSON.stringify(marker)}, "started");`);
    const proc = bunSpawn(helperCommand(fixture, helper), {
      env: { ...runnerEnv(fixture), NATS_SERVER_BIN: join(fixture.TMPDIR, "missing") },
      stderr: "pipe",
    });
    const err = await new Response(proc.stderr).text();
    expect(await proc.exited).not.toBe(0);
    expect(err).toContain("missing");
    expect(await file(marker).exists()).toBe(false);
  });
}, 20_000);

it("refuses a disallowed endpoint even if the fixture file names it exactly", () => {
  const state = mkdtempSync(join(tmpdir(), "ravi-nats-policy-"));
  try {
    for (const url of [
      "nats://127.0.0.1:4222",
      "nats://192.0.2.1:34567",
      "nats://localhost:34567",
      "nats://127.0.0.1:1023",
      "nats://127.0.0.1:65536",
      "nats://127.0.0.1:34567,nats://127.0.0.1:34568",
    ]) {
      writeFileSync(join(state, NATS_FIXTURE_FILE), url);
      expect(isFixtureBroker(url, state)).toBe(false);
    }
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
});

it("refuses an ambient, missing, malformed or default target before opening a socket", () => {
  for (const url of [
    "",
    "nats://127.0.0.1:4222",
    "nats://localhost:4222",
    "nats://127.0.0.1:0",
    "nats://127.0.0.1:65536",
    "nats://127.0.0.1:34567,nats://localhost:4222",
    "nats://example.invalid:9999",
  ]) {
    expect(() => natsTargetOptions(url, false)).toThrow("NATS_ISOLATION_REQUIRED");
  }
  expect(isFixtureBroker("nats://127.0.0.1:34567", undefined)).toBe(false);
});

it("keeps CLI audit, refresh and both profile events on the selected JetStream, even with an inherited decoy", async () => {
  await withReviewSandbox(async (decoy) => {
    const outside = await observe(decoy);
    try {
      await withReviewSandbox(async (fixture) => {
        const inside = await observe(fixture);
        try {
          const cli = "src/cli/index.ts";
          const identity = "12025550123";
          const added = JSON.parse(await child(fixture, cli, "contacts", "add", identity, "Fixture", "--json"));
          expect(added.status).toBe("added");
          await child(fixture, cli, "contacts", "approve", added.contact.id, "--json");
          const subjects = await inside.subjects();
          expect(subjects).toContain("ravi._cli.cli.contacts.add");
          expect(subjects).toContain("ravi.config.changed");
          expect(subjects).toContain("ravi.contacts.events.profile.created");
          expect(subjects).toContain(`ravi.contacts.${added.contact.id}.events.profile.created`);

          // Direct source child, no NODE_ENV or test preload. Its own .env must not opt it in either.
          const unbound = join(fixture.TMPDIR, "unbound");
          mkdirSync(unbound);
          writeFileSync(join(unbound, ".env"), `NATS_URL=${decoy.NATS_URL}\n`);
          const clean = { HOME: fixture.HOME, TMPDIR: fixture.TMPDIR, PATH: fixture.PATH, RAVI_STATE_DIR: unbound };
          expect(JSON.parse(await child(clean, cli, "contacts", "add", identity, "Fixture", "--json")).status).toBe(
            "added",
          );
          await child({ ...clean, NATS_URL: decoy.NATS_URL }, cli, "contacts", "approve", identity, "--json");

          const helper = `
            import { ensureConnected, connectNats } from "./src/nats.ts";
            import { withLiveJetStreamReader, waitForBroker } from "./src/threads/fence-adoption-live.ts";
            for (const open of [() => ensureConnected(), () => connectNats(process.env.NATS_URL),
              () => withLiveJetStreamReader(async () => {}), () => waitForBroker(undefined, 0)]) {
              try { await open(); throw Error("unexpected broker access") }
              catch (error) { if (!String(error).includes("NATS_ISOLATION_REQUIRED")) throw error; }
            }
          `;
          await child({ ...fixture, NATS_URL: decoy.NATS_URL }, "-e", helper);
          await child({ ...clean, NATS_URL: decoy.NATS_URL }, "-e", helper);
          await child(
            fixture,
            "-e",
            `
            import { ensureConnected, closeNats } from "./src/nats.ts";
            await ensureConnected();
            delete process.env.RAVI_STATE_DIR;
            try { await ensureConnected(); throw Error("stale connection") }
            catch (error) { if (!String(error).includes("NATS_ISOLATION_REQUIRED")) throw error; }
            finally { await closeNats(); }
          `,
          );
          expect(await inside.subjects()).toEqual(subjects);
          expect(await outside.subjects()).toEqual([]);
        } finally {
          await inside.close();
        }
      });
    } finally {
      await outside.close();
    }
  });
}, 60_000);

for (const [signal, status] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const) {
  it(`bounds shutdown on ${signal} when a running helper ignores SIGTERM`, async () => {
    await withReviewSandbox(async (outer) => {
      const helper = join(outer.TMPDIR, "stubborn.ts");
      const ready = join(outer.TMPDIR, "ready");
      const requested = join(outer.TMPDIR, "requested");
      const expired = join(outer.TMPDIR, "expired");
      // The helper exits on its own if escalation regresses, so the test cannot strand it.
      writeFileSync(
        helper,
        `
        import { writeFileSync } from "node:fs";
        import { dirname } from "node:path";
        process.on("SIGTERM", () => writeFileSync(${JSON.stringify(requested)}, "received"));
        setTimeout(() => {
          writeFileSync(${JSON.stringify(expired)}, "timed out");
          process.exit(1);
        }, 8000);
        writeFileSync(${JSON.stringify(ready)}, JSON.stringify({ pid: process.pid, root: dirname(process.env.RAVI_STATE_DIR) }));
      `,
      );
      const launcher = bunSpawn(helperCommand(outer, helper), {
        env: runnerEnv(outer),
        stderr: "pipe",
      });
      try {
        const deadline = Date.now() + 8000;
        while (!existsSync(ready) || !readFileSync(ready, "utf8").length) {
          if (launcher.exitCode !== null || Date.now() >= deadline) throw new Error("Helper did not start");
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        const { pid, root } = JSON.parse(readFileSync(ready, "utf8"));
        expect(existsSync(join(root, "js"))).toBe(true);
        launcher.kill(signal);
        expect(await launcher.exited, await new Response(launcher.stderr).text()).toBe(status);
        expect(existsSync(requested)).toBe(true);
        expect(existsSync(expired)).toBe(false);
        expect(() => process.kill(pid, 0)).toThrow();
        expect(existsSync(root)).toBe(false);
      } finally {
        if (launcher.exitCode === null && !launcher.signalCode) launcher.kill();
        await launcher.exited;
      }
    });
  }, 25_000);

  it(`reaps the server and removes the fixture on ${signal} before readiness`, async () => {
    await withReviewSandbox(async (outer) => {
      // exec preserves the PID. The server is live, but the launcher's pipe never sees readiness.
      const adapter = join(outer.TMPDIR, "hold-ready");
      const log = join(outer.TMPDIR, "startup.log");
      const helper = join(outer.TMPDIR, "never.ts");
      const marker = join(outer.TMPDIR, "ran");
      symlinkSync(outer.NATS_SERVER_BIN, join(outer.TMPDIR, "broker"));
      writeFileSync(
        adapter,
        [
          "#!/bin/sh",
          'dir=$(dirname "$0")',
          'echo "$$" > "$dir/pid"',
          'pwd > "$dir/root"',
          'exec "$dir/broker" "$@" 2>"$dir/startup.log"',
        ].join("\n"),
        { mode: 0o700 },
      );
      writeFileSync(helper, `await Bun.write(${JSON.stringify(marker)}, "ran");`);
      const launcher = bunSpawn(helperCommand(outer, helper), {
        env: { ...runnerEnv(outer), NATS_SERVER_BIN: adapter },
        stderr: "pipe",
      });
      try {
        const deadline = Date.now() + 8000;
        while (!existsSync(log) || !readFileSync(log, "utf8").includes("Server is ready")) {
          if (launcher.exitCode !== null || Date.now() >= deadline) throw new Error("Fixture did not reach startup");
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        const pid = Number(readFileSync(join(outer.TMPDIR, "pid"), "utf8").trim());
        const root = readFileSync(join(outer.TMPDIR, "root"), "utf8").trim();
        expect(existsSync(join(root, "js"))).toBe(true);
        expect(() => process.kill(pid, 0)).not.toThrow();
        launcher.kill(signal);
        expect(await launcher.exited, await new Response(launcher.stderr).text()).toBe(status);
        expect(launcher.signalCode ?? null).toBeNull();
        expect(() => process.kill(pid, 0)).toThrow();
        expect(existsSync(root)).toBe(false);
        expect(existsSync(marker)).toBe(false);
      } finally {
        if (launcher.exitCode === null && !launcher.signalCode) launcher.kill();
        await launcher.exited;
      }
    });
  }, 20_000);
}

it("stops a readiness retry before a second connection when the binding disappears", async () => {
  await withReviewSandbox(async (outer) => {
    const state = join(outer.TMPDIR, "retry-state");
    mkdirSync(state);
    let connections = 0;
    const server = createServer((socket) => {
      if (++connections === 1) unlinkSync(join(state, NATS_FIXTURE_FILE));
      socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const url = `nats://127.0.0.1:${(server.address() as AddressInfo).port}`;
      pinFixtureNats(state, url);
      await child(
        { ...outer, RAVI_STATE_DIR: state, NATS_URL: url },
        "-e",
        `
        import { waitForBroker } from "./src/threads/fence-adoption-live.ts";
        try { await waitForBroker(undefined, 5000); throw Error("continued after fixture removal"); }
        catch (error) { if (!String(error).includes("NATS_ISOLATION_REQUIRED")) throw error; }
      `,
      );
      expect(connections).toBe(1);
    } finally {
      server.close();
    }
  });
}, 20_000);

it("selects the current fixture after live and terminal close and preserves an explicitly selected URL", async () => {
  await withReviewSandbox(async (first) => {
    await withReviewSandbox(async (second) => {
      await child(
        { ...first, NEXT_STATE: second.RAVI_STATE_DIR, NEXT_URL: second.NATS_URL },
        "-e",
        `
        import { closeNats, connectNats, ensureConnected, isExplicitConnect } from "./src/nats.ts";
        const env = process.env;
        const first = env.NATS_URL;
        const check = async (url) => {
          try {
            const connection = await ensureConnected();
            if (!connection.getServer().endsWith(new URL(url).host)) throw Error("wrong fixture");
          } finally { await closeNats(); }
        };
        await check(first);
        await connectNats(first, { explicit: true });
        const terminal = await ensureConnected();
        await terminal.close();
        if (!terminal.isClosed() || !isExplicitConnect()) throw Error("expected a closed explicit fixture");
        await closeNats();
        await closeNats();
        if (isExplicitConnect()) throw Error("explicit state survived close");
        env.RAVI_STATE_DIR = env.NEXT_STATE;
        env.NATS_URL = env.NEXT_URL;
        await check(env.NEXT_URL);
        env.NATS_URL = first;
        await connectNats(env.NEXT_URL);
        await check(env.NEXT_URL);
      `,
      );
    });
  });
}, 20_000);

it("runs the source CLI and the follow broker test on a separate checkout of the CI commit", async () => {
  await withReviewSandbox(async (outer) => {
    const target = join(outer.TMPDIR, "source");
    const sha = targetGit(outer, process.cwd(), "rev-parse", "HEAD");
    targetGit(outer, outer.TMPDIR, "clone", "--quiet", "--shared", "--no-checkout", process.cwd(), target);
    targetGit(outer, target, "checkout", "--quiet", "--detach", sha);
    symlinkSync(join(import.meta.dir, "../node_modules"), join(outer.TMPDIR, "node_modules"));
    const env = runnerEnv(outer);
    const output = await child(
      env,
      ...launchArgs(target, sha, "cli", "contacts", "add", "12025550123", "Fixture", "--json"),
    );
    expect(JSON.parse(output).status).toBe("added");
    const proc = bunSpawn(
      [process.execPath, "--no-env-file", ...launchArgs(target, sha, "test", "src/pr/follow-broker.test.ts")],
      { env, stdout: "pipe", stderr: "pipe" },
    );
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(code, err).toBe(0);
    expect(out + err).toMatch(/\b1 pass\b/);
    expect(out + err).not.toMatch(/\b1 skip\b/);
  });
}, 60_000);

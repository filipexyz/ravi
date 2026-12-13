import { spawn as bunSpawn, file } from "bun";
import { expect, it } from "bun:test";
import {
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
import { join } from "node:path";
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
      const probe = spawnSync(["bun", "--no-env-file", "-e", 'console.log(JSON.stringify(process.env))']);
      if (probe.exitCode !== 0) throw Error("child failed");
      const env = JSON.parse(probe.stdout.toString());
      console.log(JSON.stringify({
        home: env.HOME, state: env.RAVI_STATE_DIR, broker: env.NATS_URL,
        clean: !env.RAVI_SUPPRESS_AUDIT_EVENTS && !env.RAVI_GATEWAY_URL && !env.REVIEW_CANARY,
        pinned: (await Bun.file(env.RAVI_STATE_DIR + "/.fixture-nats-url").text()) === env.NATS_URL,
      }));
    `,
    );
    const probe = JSON.parse(
      await child(
        {
          ...outer,
          RAVI_SUPPRESS_AUDIT_EVENTS: "1",
          RAVI_GATEWAY_URL: "http://fixture.invalid",
          REVIEW_CANARY: "outer",
        },
        "scripts/review-test.ts",
        "helper",
        helper,
      ),
    );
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
    const proc = bunSpawn([process.execPath, "--no-env-file", "scripts/review-test.ts", "helper", helper], {
      env: { ...fixture, NATS_SERVER_BIN: join(fixture.TMPDIR, "missing") },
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
      const launcher = bunSpawn([process.execPath, "--no-env-file", "scripts/review-test.ts", "helper", helper], {
        env: outer,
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
      const launcher = bunSpawn([process.execPath, "--no-env-file", "scripts/review-test.ts", "helper", helper], {
        env: { ...outer, NATS_SERVER_BIN: adapter },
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

it("runs the follow broker case through the launcher even when nats-server is absent from PATH", async () => {
  await withReviewSandbox(async (outer) => {
    const proc = bunSpawn(
      [process.execPath, "--no-env-file", "scripts/review-test.ts", "test", "src/pr/follow-broker.test.ts"],
      {
        env: outer,
        stdout: "pipe",
        stderr: "pipe",
      },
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
}, 20_000);

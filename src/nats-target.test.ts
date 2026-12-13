import { spawn as bunSpawn, file } from "bun";
import { expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "nats";
import { isFixtureBroker, natsTargetOptions } from "./nats-target.js";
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

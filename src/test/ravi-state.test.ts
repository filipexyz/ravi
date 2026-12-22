import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "bun:test";
import {
  calculateCost,
  loadPricingCatalog,
  prewarmPricingCatalog,
  resetPricingCatalogForTests,
} from "../costs/pricing-catalog.js";
import { cleanupIsolatedRuntimeState, createIsolatedRuntimeState } from "./runtime-state.js";
import { closeRouterDb, getDb } from "../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "./ravi-state.js";

const killProbe = "supervisor reclaims interrupted Ravi state";
// Without child adoption the supervisor deliberately leaves interrupted state in place.
it.skipIf(process.platform !== "linux")(
  killProbe,
  () => {
    if (process.env.RAVI_TEST_KILL_PROBE === "child") {
      return createIsolatedRaviState("ravi-kill-probe-").then((dir) => {
        writeFileSync(join(dir, "fixture.txt"), "interrupted");
        writeSync(2, `fixture-ready=${dir}\n`);
        process.kill(process.pid, "SIGKILL");
      });
    }

    const outer = realpathSync(mkdtempSync(join(tmpdir(), "ravi-probe-")));
    const probe = spawnSync(
      "python3",
      ["scripts/supervise-tests.py", "bun", "test", "--no-env-file", "-t", killProbe, "./src/test/ravi-state.test.ts"],
      {
        cwd: join(import.meta.dir, "../.."),
        env: { ...process.env, TMPDIR: outer, RAVI_TEST_KILL_PROBE: "child" },
        encoding: "utf8",
        timeout: 15000,
      },
    );
    expect(probe.stderr).toContain(`fixture-ready=${outer}/rt-`);
    expect(probe.signal, probe.stderr).toBe("SIGKILL");
    expect(readdirSync(outer)).toEqual([]);
    // Leave an uncertain or nonempty probe to the outer supervisor.
    rmdirSync(outer);
  },
  20000,
);

describe("isolated Ravi state", () => {
  it("releases a failed setup but ignores cleanup from a non-owner", async () => {
    const outer = process.env.RAVI_STATE_DIR;
    const suppression = process.env.RAVI_SUPPRESS_AUDIT_EVENTS;
    // A NUL forces mkdtempSync to reject after the lock has been acquired.
    await expect(createIsolatedRuntimeState("invalid\0prefix")).rejects.toThrow();
    expect(process.env.RAVI_STATE_DIR).toBe(outer);
    expect(process.env.RAVI_SUPPRESS_AUDIT_EVENTS).toBe(suppression);
    const owner = await createIsolatedRaviState();
    try {
      await cleanupIsolatedRaviState(null);
      await cleanupIsolatedRaviState(join(owner, "not-the-owner"));
      expect(process.env.RAVI_STATE_DIR).toBe(owner);
      expect(existsSync(join(tmpdir(), "ravi-test-state.lock"))).toBe(true);
    } finally {
      await cleanupIsolatedRaviState(owner);
    }
  });

  it("restores the outer sandbox before a later database consumer runs", async () => {
    const previousStateDir = process.env.RAVI_STATE_DIR;
    const outerStateDir = mkdtempSync(join(tmpdir(), "ravi-state-outer-test-"));
    let innerStateDir: string | null = null;
    try {
      process.env.RAVI_STATE_DIR = outerStateDir;
      innerStateDir = await createIsolatedRaviState("ravi-state-inner-test-");
      expect(process.env.RAVI_STATE_DIR).toBe(innerStateDir);
      await cleanupIsolatedRaviState(innerStateDir);
      innerStateDir = null;

      // Assert before getDb: a regression must never open the operator's DB.
      expect(process.env.RAVI_STATE_DIR).toBe(outerStateDir);
      const databases = getDb().query("PRAGMA database_list").all() as { name: string; file: string }[];
      expect(databases.find((database) => database.name === "main")?.file).toBe(
        realpathSync(join(outerStateDir, "ravi.db")),
      );
      expect(existsSync(outerStateDir)).toBe(true);
    } finally {
      if (innerStateDir) await cleanupIsolatedRaviState(innerStateDir);
      closeRouterDb();
      if (previousStateDir === undefined) delete process.env.RAVI_STATE_DIR;
      else process.env.RAVI_STATE_DIR = previousStateDir;
      rmSync(outerStateDir, { recursive: true, force: true });
    }
  });

  it("removes its temporary directory during cleanup", async () => {
    let stateDir: string | null = null;

    try {
      stateDir = await createIsolatedRaviState("ravi-state-cleanup-test-");
      writeFileSync(join(stateDir, "fixture.txt"), "test fixture");

      await cleanupIsolatedRaviState(stateDir);
      expect(existsSync(stateDir)).toBe(false);
      stateDir = null;
    } finally {
      if (stateDir) await cleanupIsolatedRaviState(stateDir);
    }
  });
});

function delayedCatalogResponse() {
  let release!: () => void;
  const promise = new Promise<Response>((resolve) => {
    release = () => resolve(Response.json({}));
  });
  return { promise, release };
}

describe("runtime pricing isolation", () => {
  it("requires a fresh fetch when reopening the same path after cleanup", async () => {
    const dir = await createIsolatedRuntimeState("ravi-pricing-reset-");
    await cleanupIsolatedRuntimeState(dir);
    let calls = 0;
    try {
      expect(existsSync(dir)).toBe(false);
      await loadPricingCatalog({
        env: { RAVI_STATE_DIR: dir },
        fetchImpl: async () => {
          calls++;
          return Response.json({});
        },
      });
      expect(calls).toBe(1);
    } finally {
      resetPricingCatalogForTests();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reproduces a late cold-cache write in a disposable control directory", async () => {
    const root = mkdtempSync(join(tmpdir(), "ravi-pricing-control-"));
    const state = mkdtempSync(join(root, "state-"));
    const response = delayedCatalogResponse();
    const cold = { env: { RAVI_STATE_DIR: state }, fetchImpl: () => response.promise };
    try {
      prewarmPricingCatalog(cold);
      // Join the actual in-flight request, so the test needs no timer or network.
      const settled = loadPricingCatalog(cold);
      rmSync(state, { recursive: true, force: true });
      expect(existsSync(state)).toBe(false);
      response.release();
      await settled;
      expect(existsSync(join(state, "pricing", "model_prices_and_context_window.json"))).toBe(true);
    } finally {
      resetPricingCatalogForTests();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps prewarm and usage offline across repeated host and launcher teardowns", async () => {
    for (const prefix of ["ravi-runtime-trace-test-", "ravi-hold-launcher-"]) {
      for (const rate of [1, 2, 3]) {
        const response = delayedCatalogResponse();
        let calls = 0;
        const fetchImpl = () => {
          calls++;
          return response.promise;
        };
        const dir = await createIsolatedRuntimeState(prefix, {
          fixture: { input_cost_per_token: rate, output_cost_per_token: 0 },
        });
        const options = { fetchImpl };
        prewarmPricingCatalog(options);
        const cost = calculateCost(
          "fixture",
          { inputTokens: 1, outputTokens: 0, cacheRead: 0, cacheCreation: 0 },
          options,
        );
        try {
          await cleanupIsolatedRuntimeState(dir);
          expect(existsSync(dir)).toBe(false);
          response.release();
          expect((await cost).totalCost).toBeCloseTo(rate);
          expect(calls).toBe(0);
          expect(existsSync(dir)).toBe(false);
        } finally {
          response.release();
          await cost;
          rmSync(dir, { recursive: true, force: true });
        }
      }
    }
  });
});

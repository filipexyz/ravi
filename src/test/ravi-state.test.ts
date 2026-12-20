import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

describe("isolated Ravi state", () => {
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

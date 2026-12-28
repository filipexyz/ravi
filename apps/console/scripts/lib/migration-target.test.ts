import { describe, expect, test } from "bun:test";

import { migrationDecision } from "./migration-target";

describe("migrationDecision", () => {
  test("a Vercel production build migrates", () => {
    expect(migrationDecision({ VERCEL: "1", VERCEL_ENV: "production" })).toEqual({
      run: true,
      reason: "vercel-production",
    });
  });

  test("a Vercel preview build never migrates", () => {
    expect(migrationDecision({ VERCEL: "1", VERCEL_ENV: "preview" })).toEqual({
      run: false,
      reason: "vercel-non-production",
      environment: "preview",
    });
  });

  test("a Vercel development build never migrates", () => {
    expect(migrationDecision({ VERCEL: "1", VERCEL_ENV: "development" }).run).toBe(false);
  });

  test("a Vercel build that does not say its environment does not migrate", () => {
    expect(migrationDecision({ VERCEL: "1" })).toEqual({
      run: false,
      reason: "vercel-non-production",
      environment: "(unset)",
    });
    expect(migrationDecision({ VERCEL: "1", VERCEL_ENV: "  " }).run).toBe(false);
    expect(migrationDecision({ VERCEL: "1", VERCEL_ENV: "Production" }).run).toBe(false);
  });

  test("builds outside Vercel keep migrating (local, CI, standalone image)", () => {
    expect(migrationDecision({})).toEqual({ run: true, reason: "not-vercel" });
    expect(migrationDecision({ VERCEL_ENV: "preview" })).toEqual({ run: true, reason: "not-vercel" });
  });
});

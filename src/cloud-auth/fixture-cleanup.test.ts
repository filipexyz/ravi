import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { installCloudAuthTestState, isolateCloudAuthState } from "../test/cloud-auth-state.js";

describe("state teardown after a failing test", () => {
  let restoreOuter: () => void;
  let outer: string;
  let inner: string;
  beforeAll(() => {
    restoreOuter = isolateCloudAuthState();
    outer = process.env.RAVI_STATE_DIR!;
    delete process.env.RAVI_CLOUD_AUTH_BACKEND;
  });

  installCloudAuthTestState();

  it.failing("throws after entering the temporary state", () => {
    inner = process.env.RAVI_STATE_DIR!;
    throw new Error("intentional fixture failure");
  });

  // Outside the expected failure so a broken teardown fails the suite.
  afterAll(() => {
    try {
      expect(inner).toBeTruthy();
      expect(inner).not.toBe(outer);
      expect(existsSync(inner)).toBe(false);
      expect(process.env.RAVI_STATE_DIR).toBe(outer);
      expect(existsSync(outer)).toBe(true);
      expect(Object.hasOwn(process.env, "RAVI_CLOUD_AUTH_BACKEND")).toBe(false);
    } finally {
      restoreOuter();
    }
  });
});

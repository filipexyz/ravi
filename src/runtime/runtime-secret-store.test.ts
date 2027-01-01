import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { writeFileSecret } from "../credentials/file-backend.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import {
  isRuntimeSecretRef,
  readRuntimeSecret,
  runtimeSecretConnection,
  runtimeSecretConnectionFromRef,
  writeRuntimeSecret,
} from "./runtime-secret-store.js";

describe("runtime-secret-store", () => {
  beforeEach(async () => {
    await createIsolatedRaviState("ravi-runtime-secret-store-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(process.env.RAVI_STATE_DIR);
  });

  it("stores a secret under the reference it returns and reads the latest value back", () => {
    // One connection per credential id: stable for the same id, distinct for another one.
    const connection = runtimeSecretConnection("claude", "rcred_a");
    expect(connection).toMatch(/^claude-[a-f0-9]{32}$/);
    expect(runtimeSecretConnection("claude", "rcred_a")).toBe(connection);
    expect(runtimeSecretConnection("claude", "rcred_b")).not.toBe(connection);

    const ref = writeRuntimeSecret(connection, "sk-ant-api03-first");
    expect(ref).toBe(`ravi-secret:${connection}`);
    expect(isRuntimeSecretRef(ref)).toBe(true);
    expect(runtimeSecretConnectionFromRef(ref)).toBe(connection);
    expect(readRuntimeSecret(ref)).toBe("sk-ant-api03-first");

    // Same connection: the value rotates in place, one file.
    expect(writeRuntimeSecret(connection, "sk-ant-api03-second")).toBe(ref);
    expect(readRuntimeSecret(ref)).toBe("sk-ant-api03-second");
    const directory = join(process.env.RAVI_STATE_DIR!, "credential-secrets");
    expect(readdirSync(directory)).toHaveLength(1);
    // The reference holds no part of the secret.
    expect(ref).not.toContain("sk-ant");
    expect(readFileSync(join(directory, readdirSync(directory)[0]!), "utf8")).toBe("sk-ant-api03-second");
  });

  it("gives each revision of a credential's secret its own reference", () => {
    expect(runtimeSecretConnection("claude", "rcred_a", 1)).not.toBe(runtimeSecretConnection("claude", "rcred_a", 2));
    expect(runtimeSecretConnection("claude", "rcred_a", 1)).not.toBe(runtimeSecretConnection("claude", "rcred_a"));
    expect(runtimeSecretConnection("claude", "rcred_a", 0)).toBe(runtimeSecretConnection("claude", "rcred_a"));
  });

  it("reads only secrets in its own namespace, never one another feature stored in the same directory", () => {
    // A broker connection stored with the same connection name under another provider.
    writeFileSecret({ provider: "github", connection: "claude-x", secret: "ghp-other-feature" });
    expect(() => readRuntimeSecret("ravi-secret:claude-x")).toThrow();
    // A file reference, an env reference or a path is never a runtime secret reference.
    for (const ref of [
      "file:" + "a".repeat(64),
      "env:ANTHROPIC_API_KEY",
      "ravi-secret:../x",
      "ravi-secret:",
      "ravi-secret:A",
    ]) {
      expect(isRuntimeSecretRef(ref)).toBe(false);
      expect(runtimeSecretConnectionFromRef(ref)).toBeNull();
      expect(() => readRuntimeSecret(ref)).toThrow();
    }
    expect(() => writeRuntimeSecret("../escape", "x")).toThrow();
  });
});

import { describe, expect, it } from "bun:test";
import { PERSON_FAILURE_SENTENCES } from "./person-failure-sentence.js";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publicRuntimeFailureDetail } from "./public-failure.js";
import {
  RUNTIME_PROVIDER_UNAVAILABLE,
  preflightProviderBinary,
  RuntimeProviderUnavailableError,
  spawnProviderProcess,
  toRuntimeProviderUnavailableError,
} from "./provider-unavailable.js";

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: spawn '/secret/home/bin/tool'`), { code });
}

describe("provider unavailable mapping", () => {
  it("maps ENOENT and EACCES to typed errors with a suggested action and no path", () => {
    const missing = toRuntimeProviderUnavailableError(errno("ENOENT"), "grok");
    const denied = toRuntimeProviderUnavailableError(errno("EACCES"), "pi");
    expect(missing).toBeInstanceOf(RuntimeProviderUnavailableError);
    expect(missing?.code).toBe(RUNTIME_PROVIDER_UNAVAILABLE);
    expect(missing?.reason).toBe("binary_not_found");
    expect(denied?.reason).toBe("binary_not_executable");
    for (const error of [missing, denied]) {
      expect(error?.suggestedAction.length).toBeGreaterThan(20);
      expect(`${error?.message} ${error?.suggestedAction}`).not.toContain("/secret");
      // A person reads a Portuguese sentence; the provider name and the reason stay with the operator.
      expect(publicRuntimeFailureDetail(error?.message ?? "")).toBe(PERSON_FAILURE_SENTENCES.runtimeUnavailable);
    }
    expect(toRuntimeProviderUnavailableError(new Error("boom"), "codex")).toBeNull();
    expect(toRuntimeProviderUnavailableError(errno("EMFILE"), "codex")).toBeNull();
  });

  it("spawnProviderProcess throws the typed error for a missing binary", () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-provider-unavailable-"));
    expect(() => spawnProviderProcess("codex", join(dir, "nope"), [], {})).toThrow(RuntimeProviderUnavailableError);
  });

  it("resolves a bare command through the spawn PATH and tells missing from non-executable", () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-provider-unavailable-"));
    const tool = join(dir, "fake-tool");
    writeFileSync(tool, "#!/bin/sh\nexit 0\n");
    chmodSync(tool, 0o644);
    const env = { PATH: dir };
    let denied: unknown;
    try {
      spawnProviderProcess("codex", "fake-tool", [], { env });
    } catch (error) {
      denied = error;
    }
    expect(denied).toBeInstanceOf(RuntimeProviderUnavailableError);
    expect((denied as RuntimeProviderUnavailableError).reason).toBe("binary_not_executable");
    expect(() => spawnProviderProcess("codex", "absent-tool", [], { env })).toThrow(RuntimeProviderUnavailableError);
    chmodSync(tool, 0o755);
    const child = spawnProviderProcess("codex", "fake-tool", [], { env, stdio: "ignore" });
    expect(child.pid).toBeGreaterThan(0);
  });

  it("resolves a relative command against the spawn cwd, not the daemon cwd", () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-provider-unavailable-"));
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin", "provider"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(dir, "bin", "provider"), 0o755);
    const child = spawnProviderProcess("codex", "./bin/provider", [], { cwd: dir, stdio: "ignore" });
    expect(child.pid).toBeGreaterThan(0);
    expect(() => spawnProviderProcess("codex", "./bin/provider", [], { cwd: tmpdir() })).toThrow(
      RuntimeProviderUnavailableError,
    );
  });

  it("keeps empty PATH entries as the cwd and falls back to a default PATH without one", () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-provider-unavailable-"));
    writeFileSync(join(dir, "local-tool"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(dir, "local-tool"), 0o755);
    expect(() => preflightProviderBinary("codex", "local-tool", { PATH: ":/usr/bin" }, dir)).not.toThrow();
    expect(() => preflightProviderBinary("codex", "local-tool", { PATH: "/usr/bin" }, dir)).toThrow(
      RuntimeProviderUnavailableError,
    );
    // env without PATH uses the default search path, not the daemon PATH.
    expect(
      spawnProviderProcess("codex", "sh", ["-c", "exit 0"], { cwd: dir, env: {}, stdio: "ignore" }).pid,
    ).toBeGreaterThan(0);
  });

  it("does not report a missing cwd as a missing binary", () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-provider-unavailable-"));
    let thrown: unknown;
    try {
      spawnProviderProcess("codex", "sh", ["-c", "exit 0"], { cwd: join(dir, "gone"), stdio: "ignore" });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).not.toBeInstanceOf(RuntimeProviderUnavailableError);
  });

  it("resolves relative PATH entries against the spawn cwd", () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-provider-unavailable-"));
    mkdirSync(join(dir, "tools"));
    writeFileSync(join(dir, "tools", "rel-tool"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(dir, "tools", "rel-tool"), 0o755);
    expect(() => preflightProviderBinary("codex", "rel-tool", { PATH: "tools" }, dir)).not.toThrow();
    expect(() => preflightProviderBinary("codex", "rel-tool", { PATH: "tools" }, tmpdir())).toThrow(
      RuntimeProviderUnavailableError,
    );
  });
});

import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  SIDECAR_BINARY_ENV,
  SIDECAR_BINARY_NAME,
  SIDECAR_TARGETS,
  resolveSidecarBinary,
  sidecarTargetFor,
} from "./sidecar-binary.js";

const repoRoot = join(import.meta.dir, "..", "..", "..", "..");
const readRepoFile = (path: string): string => readFileSync(join(repoRoot, path), "utf8");

describe("sidecar binary resolution", () => {
  it("maps the platforms the release builds", () => {
    expect(sidecarTargetFor("darwin", "arm64")).toBe("darwin-arm64");
    expect(sidecarTargetFor("darwin", "x64")).toBe("darwin-amd64");
    expect(sidecarTargetFor("linux", "x64")).toBe("linux-amd64");
    expect(sidecarTargetFor("linux", "arm64")).toBe("linux-arm64");
    expect(SIDECAR_TARGETS).toHaveLength(4);
  });

  it("refuses platforms without a build instead of guessing", () => {
    expect(sidecarTargetFor("win32", "x64")).toBeNull();
    expect(sidecarTargetFor("linux", "ia32")).toBeNull();
    expect(resolveSidecarBinary({ packageRoot: "/pkg", platform: "freebsd", arch: "x64" })).toEqual({
      ok: false,
      code: "SIDECAR_UNSUPPORTED_PLATFORM",
      platform: "freebsd",
      arch: "x64",
    });
  });

  it("resolves the packaged binary under dist/sidecars", () => {
    expect(resolveSidecarBinary({ packageRoot: "/pkg", platform: "darwin", arch: "arm64", env: {} })).toEqual({
      ok: true,
      target: "darwin-arm64",
      path: "/pkg/dist/sidecars/whatsapp/darwin-arm64/ravi-whatsapp-sidecar",
      source: "package",
    });
  });

  it("lets an explicit override win, even on an unsupported platform", () => {
    const result = resolveSidecarBinary({
      packageRoot: "/pkg",
      platform: "freebsd",
      arch: "x64",
      env: { [SIDECAR_BINARY_ENV]: " /opt/sidecar " },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.path).toBe("/opt/sidecar");
      expect(result.source).toBe("env");
    }
  });
});

describe("sidecar packaging stays wired to the release", () => {
  const buildScript = readRepoFile("scripts/build-whatsapp-sidecar.sh");

  it("builds exactly the targets the resolver maps", () => {
    const line = buildScript.match(/^targets=\((.*)\)$/m)?.[1];
    expect(line).toBeDefined();
    expect(line?.trim().split(/\s+/)).toEqual([...SIDECAR_TARGETS]);
  });

  it("writes the layout the resolver reads, under a directory the package ships", () => {
    expect(buildScript).toContain('binary="' + SIDECAR_BINARY_NAME + '"');
    expect(buildScript).toContain('out="$root/dist/sidecars/whatsapp"');
    const files = (JSON.parse(readRepoFile("package.json")) as { files: string[] }).files;
    expect(files).toContain("dist/sidecars/");
  });

  it("ships the GPL-3.0 text, the corresponding-source pointer and the license files with the binaries", () => {
    for (const shipped of ["LICENSE-GPL-3.0", "SOURCE.md", "THIRD_PARTY_NOTICES.md", "SHA256SUMS", "licenses"]) {
      expect(buildScript).toContain(shipped);
    }
    const verify = readRepoFile("scripts/verify-whatsapp-sidecar-package.sh");
    for (const required of ["LICENSE-GPL-3.0", "SOURCE.md", "fi_libsignal@", "fi_whatsmeow@", "--selftest"]) {
      expect(verify).toContain(required);
    }
  });

  it("builds and verifies the sidecar before the release publishes the package", () => {
    const release = readRepoFile(".github/workflows/version.yml");
    const build = release.indexOf("scripts/build-whatsapp-sidecar.sh");
    const bundle = release.indexOf("bun run build");
    const verify = release.indexOf("scripts/verify-whatsapp-sidecar-package.sh");
    const publish = release.indexOf("npm publish");
    expect(build).toBeGreaterThan(-1);
    expect(build).toBeLessThan(bundle);
    expect(verify).toBeGreaterThan(bundle);
    expect(verify).toBeLessThan(publish);
    // A change that only touches the sidecar must still publish a release.
    expect(release).toContain("sidecars/|package");
  });

  it("resolves every packaged target without touching the disk, so a missing binary stays inert", () => {
    const packageRoot = join(repoRoot, "this-package-root-does-not-exist");
    for (const target of SIDECAR_TARGETS) {
      const [os, arch] = target.split("-") as [string, string];
      const result = resolveSidecarBinary({
        packageRoot,
        platform: os,
        arch: arch === "amd64" ? "x64" : arch,
        env: {},
      });
      expect(result).toEqual({
        ok: true,
        target,
        path: join(packageRoot, "dist", "sidecars", "whatsapp", target, SIDECAR_BINARY_NAME),
        source: "package",
      });
      // The resolver only computes a path: the file is not there and nothing complained or started.
      expect(result.ok && existsSync(result.path)).toBe(false);
    }
  });
});

import { describe, expect, it } from "bun:test";
import { SIDECAR_BINARY_ENV, SIDECAR_TARGETS, resolveSidecarBinary, sidecarTargetFor } from "./sidecar-binary.js";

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

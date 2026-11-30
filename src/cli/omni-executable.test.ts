import { describe, expect, it } from "bun:test";
import {
  OMNI_CLI_PATH_ENV,
  omniChildPath,
  omniNotFoundMessage,
  resolveOmniExecutable,
  type OmniExecutableResolution,
} from "./omni-executable.js";

/** A filesystem that holds exactly these executables. */
function withFiles(...files: string[]) {
  const present = new Set(files);
  return (path: string) => present.has(path);
}

const THIN_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

describe("resolveOmniExecutable", () => {
  it("finds omni in the global bun bin when the PATH lacks it (the daemon started from a non-interactive shell)", () => {
    const result = resolveOmniExecutable({
      env: { PATH: THIN_PATH },
      home: "/root",
      execPath: "/usr/local/bin/bun",
      isExecutable: withFiles("/root/.bun/bin/omni"),
    });
    expect(result).toEqual({ found: true, path: "/root/.bun/bin/omni", source: "home-bun" });
  });

  it("prefers BUN_INSTALL over the home default, and the PATH over both", () => {
    const files = withFiles("/opt/bun/bin/omni", "/root/.bun/bin/omni", "/usr/local/bin/omni");
    const base = { home: "/root", execPath: "/usr/local/bin/bun", isExecutable: files };
    expect(resolveOmniExecutable({ ...base, env: { PATH: THIN_PATH, BUN_INSTALL: "/opt/bun" } })).toEqual({
      found: true,
      path: "/usr/local/bin/omni",
      source: "path",
    });
    expect(resolveOmniExecutable({ ...base, env: { PATH: "/usr/bin", BUN_INSTALL: "/opt/bun" } })).toEqual({
      found: true,
      path: "/opt/bun/bin/omni",
      source: "bun-install",
    });
  });

  it("falls back to the directory of the runtime that runs Ravi", () => {
    const result = resolveOmniExecutable({
      env: { PATH: "/usr/bin" },
      home: "/root",
      execPath: "/srv/tools/bin/bun",
      isExecutable: withFiles("/srv/tools/bin/omni"),
    });
    expect(result).toEqual({ found: true, path: "/srv/tools/bin/omni", source: "runtime-dir" });
  });

  it("lets OMNI_CLI_PATH win over everything else", () => {
    const result = resolveOmniExecutable({
      env: { PATH: THIN_PATH, [OMNI_CLI_PATH_ENV]: "/custom/omni" },
      home: "/root",
      execPath: "/usr/local/bin/bun",
      isExecutable: withFiles("/custom/omni", "/usr/local/bin/omni", "/root/.bun/bin/omni"),
    });
    expect(result).toEqual({ found: true, path: "/custom/omni", source: "env" });
  });

  it("does not trust an OMNI_CLI_PATH that is relative or not executable, and keeps looking", () => {
    const files = withFiles("/usr/local/bin/omni");
    const base = { home: "/root", execPath: "/usr/local/bin/bun", isExecutable: files };
    for (const bad of ["./omni", "/missing/omni"]) {
      const result = resolveOmniExecutable({ ...base, env: { PATH: THIN_PATH, [OMNI_CLI_PATH_ENV]: bad } });
      expect(result).toEqual({ found: true, path: "/usr/local/bin/omni", source: "path" });
    }
  });

  it("skips relative and empty PATH entries so the current directory never supplies the binary", () => {
    const result = resolveOmniExecutable({
      env: { PATH: `:.:bin:${THIN_PATH}` },
      home: "/root",
      execPath: "/usr/local/bin/bun",
      isExecutable: withFiles("omni", "./omni", "bin/omni"),
    });
    expect(result.found).toBe(false);
  });

  it("reports every place it looked when omni is nowhere", () => {
    const result = resolveOmniExecutable({
      env: { PATH: THIN_PATH, BUN_INSTALL: "/opt/bun", [OMNI_CLI_PATH_ENV]: "/missing/omni" },
      home: "/root",
      execPath: "/usr/local/bin/bun",
      isExecutable: withFiles(),
    });
    expect(result).toEqual({
      found: false,
      searched: [
        "OMNI_CLI_PATH=/missing/omni",
        `PATH=${THIN_PATH}`,
        "/opt/bun/bin/omni",
        "/root/.bun/bin/omni",
        "/usr/local/bin/omni",
      ],
    });
    const message = omniNotFoundMessage((result as Extract<OmniExecutableResolution, { found: false }>).searched);
    expect(message).toContain("/root/.bun/bin/omni");
    expect(message).toContain("OMNI_CLI_PATH");
    expect(message).not.toContain("not found in PATH.");
  });

  it("does not list the same candidate twice when the runtime directory is the global bun bin", () => {
    const result = resolveOmniExecutable({
      env: { PATH: "/usr/bin" },
      home: "/root",
      execPath: "/root/.bun/bin/bun",
      isExecutable: withFiles(),
    });
    expect(result).toEqual({
      found: false,
      searched: ["OMNI_CLI_PATH (not set)", "PATH=/usr/bin", "/root/.bun/bin/omni"],
    });
  });
});

describe("omniChildPath", () => {
  it("leaves the PATH alone when omni came from it", () => {
    const found = { found: true, path: "/usr/local/bin/omni", source: "path" } as const;
    expect(omniChildPath(found, THIN_PATH)).toBe(THIN_PATH);
  });

  it("puts the directory of a binary found elsewhere first, so its shebang interpreter resolves", () => {
    const found = { found: true, path: "/root/.bun/bin/omni", source: "home-bun" } as const;
    expect(omniChildPath(found, THIN_PATH)).toBe(`/root/.bun/bin:${THIN_PATH}`);
    expect(omniChildPath(found, undefined)).toBe("/root/.bun/bin");
  });
});

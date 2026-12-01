import { afterEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { packageRootFrom } from "./package-root.js";
import { resolveSidecarBinary, SIDECAR_BINARY_NAME } from "./sidecar-binary.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A package laid out like the install: manifest, one module file, and the sidecar binary for darwin-arm64. */
function installLayout(prefix: string, moduleRelative: string) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ravi-package-root-")));
  dirs.push(base);
  const root = join(base, prefix);
  const binaryDir = join(root, "dist", "sidecars", "whatsapp", "darwin-arm64");
  mkdirSync(binaryDir, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "ravi.bot" }));
  const binary = join(binaryDir, SIDECAR_BINARY_NAME);
  writeFileSync(binary, "#!/bin/sh\n");
  chmodSync(binary, 0o755);
  const modulePath = join(root, moduleRelative);
  mkdirSync(join(modulePath, ".."), { recursive: true });
  writeFileSync(modulePath, "");
  return { base, root, modulePath };
}

/** The path the runner would spawn for a module at `modulePath`. */
function spawnedBinary(modulePath: string): string {
  const resolution = resolveSidecarBinary({
    packageRoot: packageRootFrom(pathToFileURL(modulePath).href),
    platform: "darwin",
    arch: "arm64",
    env: {},
  });
  if (!resolution.ok) throw new Error("no sidecar target");
  return resolution.path;
}

describe("packageRootFrom", () => {
  it("finds the package from the installed bundle, where three fixed `..` land one directory too high", () => {
    const { root, modulePath } = installLayout(
      join("global", "node_modules", "ravi.bot"),
      join("dist", "bundle", "index.js"),
    );
    expect(packageRootFrom(pathToFileURL(modulePath).href)).toBe(root);
    expect(existsSync(spawnedBinary(modulePath))).toBe(true);
  });

  it("finds the package from the source tree", () => {
    const { root, modulePath } = installLayout("checkout", join("src", "channels", "whatsapp", "driver.ts"));
    expect(packageRootFrom(pathToFileURL(modulePath).href)).toBe(root);
    expect(existsSync(spawnedBinary(modulePath))).toBe(true);
  });

  it("does not stop at an unrelated package.json inside the package", () => {
    const { root, modulePath } = installLayout(join("node_modules", "ravi.bot"), join("dist", "bundle", "index.js"));
    writeFileSync(join(root, "dist", "package.json"), JSON.stringify({ name: "something-else" }));
    expect(packageRootFrom(pathToFileURL(modulePath).href)).toBe(root);
  });

  it("works through a linked prefix", () => {
    const { base, root } = installLayout("real", join("dist", "bundle", "index.js"));
    const link = join(base, "linked");
    symlinkSync(root, link);
    const viaLink = join(link, "dist", "bundle", "index.js");
    expect(packageRootFrom(pathToFileURL(viaLink).href)).toBe(link);
    expect(existsSync(spawnedBinary(viaLink))).toBe(true);
  });

  it("falls back to the source-tree guess when no package is found, so the caller can report a missing binary", () => {
    const modulePath = join(tmpdir(), "nowhere", "a", "b", "c", "module.js");
    const none = { exists: () => false, readText: () => "" };
    expect(packageRootFrom(pathToFileURL(modulePath).href, none)).toBe(join(tmpdir(), "nowhere"));
  });
});

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRuntimeFile, pruneNodeModules } from "../../scripts/release/prune-node-modules.js";

let modules: string;
const put = (path: string, data = "x") => {
  mkdirSync(join(modules, path, ".."), { recursive: true });
  writeFileSync(join(modules, path), data);
};
beforeEach(() => {
  modules = join(mkdtempSync(join(tmpdir(), "ravi-prune-")), "node_modules");
  mkdirSync(modules);
});
afterEach(() => rmSync(join(modules, ".."), { recursive: true, force: true }));

describe("release package pruning (types, maps and docs)", () => {
  it("keeps a types-only package whole even when it ships an extensionless license", () => {
    put("type-fest/package.json", "{}");
    put("type-fest/license-mit");
    put("type-fest/index.d.ts");
    put("type-fest/source/basic.d.ts");
    pruneNodeModules(modules);
    expect(existsSync(join(modules, "type-fest/index.d.ts"))).toBe(true);
    expect(existsSync(join(modules, "type-fest/source/basic.d.ts"))).toBe(true);
  });

  it("drops declarations, maps and docs from a package that has runtime code, keeping licenses", () => {
    put("sdk/package.json", "{}");
    put("sdk/index.js");
    put("sdk/index.d.ts");
    put("sdk/index.js.map");
    put("sdk/index.d.ts.map");
    put("sdk/CHANGELOG.md");
    put("sdk/LICENSE");
    put("sdk/README.md");
    pruneNodeModules(modules);
    for (const gone of ["index.d.ts", "index.js.map", "index.d.ts.map", "CHANGELOG.md"]) {
      expect(existsSync(join(modules, "sdk", gone))).toBe(false);
    }
    for (const kept of ["index.js", "LICENSE", "README.md", "package.json"]) {
      expect(existsSync(join(modules, "sdk", kept))).toBe(true);
    }
  });

  it("never prunes typescript (its compiler reads lib.*.d.ts at run time)", () => {
    put("typescript/package.json", "{}");
    put("typescript/lib/typescript.js");
    put("typescript/lib/lib.es2020.d.ts");
    pruneNodeModules(modules);
    expect(existsSync(join(modules, "typescript/lib/lib.es2020.d.ts"))).toBe(true);
  });

  it("classifies runtime files by extension, extensionless binaries as runtime, licenses not", () => {
    expect(isRuntimeFile("index.mjs")).toBe(true);
    expect(isRuntimeFile("addon.node")).toBe(true);
    expect(isRuntimeFile("ravi-whatsapp-sidecar")).toBe(true);
    expect(isRuntimeFile("license-mit")).toBe(false);
    expect(isRuntimeFile("LICENSE")).toBe(false);
    expect(isRuntimeFile("package.json")).toBe(false);
    expect(isRuntimeFile("index.d.ts")).toBe(false);
  });
});

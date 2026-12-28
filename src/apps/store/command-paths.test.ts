/**
 * A store app runs only files inside its approved copy (spec apps/store, "Package and classes", "Discovery and run").
 * Every fixture here is inert: the commands are manifest text that no test executes, and the "outside" paths point at
 * a folder that only holds a marker file.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkAppManifests, discoverAppManifests } from "../service.js";
import type { RaviAppManifest } from "../types.js";
import { appCommandEscapes, APP_COMMAND_OUTSIDE_PACKAGE } from "./command-paths.js";
import {
  commitChange,
  planRollback,
  prepareLocalInstall,
  verifyInstalled,
  type StoreOperationContext,
} from "./install.js";
import { checkPackageFiles, packageTreeHash, readPackageDir } from "./package.js";
import { assertStoreAppRunnable } from "./run-guard.js";
import { AppStoreError } from "./types.js";

const INERT_CLI = "// inert fixture: never executed by these tests\nexport {};\n";

function manifest(id: string, command: string, extra: Partial<RaviAppManifest> = {}): RaviAppManifest {
  return {
    schema: "ravi.app/v1",
    id,
    name: id,
    version: "0.1.0",
    description: "fixture",
    interfaces: { cli: { command: "bun ./cli.ts", json: true, health: "bun ./cli.ts health --json" } },
    context: { allow: ["read:context:whoami"] },
    operations: {
      [`${id}.list`]: { interface: "cli", command, mutating: false, permission: `${id}:read` },
    },
    permissions: { required: [`${id}:read`], optional: [], mutating: [] },
    ...extra,
  };
}

function writeApp(dir: string, app: RaviAppManifest): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ravi.app.json"), `${JSON.stringify(app, null, 2)}\n`);
  writeFileSync(join(dir, "cli.ts"), INERT_CLI);
}

function escapesOf(command: string, extra: Partial<RaviAppManifest> = {}): string[] {
  return appCommandEscapes(manifest("fx", command, extra)).map((escape) => escape.token);
}

function storeCode(run: () => unknown): string | null {
  try {
    run();
  } catch (error) {
    if (error instanceof AppStoreError) return error.code;
    throw error;
  }
  return null;
}

let work: string;
let outside: string;
let ctx: StoreOperationContext;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ravi-app-paths-"));
  const state = join(work, "state");
  mkdirSync(state, { recursive: true });
  outside = join(work, "checkout");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "cli.ts"), INERT_CLI);
  ctx = { env: { ...process.env, RAVI_STATE_DIR: state }, cwd: work };
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

describe("appCommandEscapes", () => {
  it("accepts commands that name only files inside the app folder or PATH executables", () => {
    expect(escapesOf("bun ./cli.ts list {args} --json")).toEqual([]);
    expect(escapesOf("bun cli.ts list {args}")).toEqual([]);
    expect(escapesOf("bun src/cli.ts list {args}")).toEqual([]);
    expect(escapesOf("./bin/run.sh {args}")).toEqual([]);
    expect(escapesOf("bun ./cli.ts --base-url=https://example.test/x {args}")).toEqual([]);
    expect(escapesOf("ravi pages published --json {args}")).toEqual([]);
    // The router runs `ravi` as the running CLI whatever path the token names.
    expect(escapesOf("/opt/elsewhere/ravi pages published {args}")).toEqual([]);
  });

  it("flags an absolute script, a home path, a path that climbs out and an absolute flag value", () => {
    expect(escapesOf("bun /home/someone/checkout/cli.ts list {args} --json")).toEqual([
      "/home/someone/checkout/cli.ts",
    ]);
    expect(escapesOf("bun ~/checkout/cli.ts {args}")).toEqual(["~/checkout/cli.ts"]);
    expect(escapesOf("bun ../checkout/cli.ts {args}")).toEqual(["../checkout/cli.ts"]);
    expect(escapesOf("bun lib/../../checkout/cli.ts {args}")).toEqual(["lib/../../checkout/cli.ts"]);
    expect(escapesOf("bun ./cli.ts --config=/etc/app.json {args}")).toEqual(["--config=/etc/app.json"]);
    expect(escapesOf("bun ./cli.ts --config /etc/app.json {args}")).toEqual(["/etc/app.json"]);
  });

  it("flags an absolute executable that is not ravi", () => {
    expect(escapesOf("/usr/local/bin/runner {args}")).toEqual(["/usr/local/bin/runner"]);
    expect(escapesOf("/home/someone/checkout/run.sh {args}")).toEqual(["/home/someone/checkout/run.sh"]);
  });

  it("reads every command site: health, the CLI interface, health checks and script handoffs", () => {
    const sites = appCommandEscapes(
      manifest("fx", "bun ./cli.ts list {args}", {
        interfaces: { cli: { command: "bun /x/cli.ts", json: true, health: "bun /x/cli.ts health" } },
        health: { checks: [{ id: "h", command: "bun /x/cli.ts health" }] },
      } as Partial<RaviAppManifest>),
    ).map((escape) => escape.site);
    expect(sites).toEqual(["interfaces.cli.command", "interfaces.cli.health", "health.checks[0].command"]);
  });

  it("does not throw on a script handoff whose flags is not an array (the manifest check reports it)", () => {
    const app = manifest("fx", "bun ./cli.ts list {args}", {
      operations: {
        "fx.build": {
          interface: "script",
          script: "lib/build.js",
          handoff: { command: "bun /x/cli.ts {args}", outputFlag: "--dir", flags: 7 },
          mutating: false,
        },
      },
    } as unknown as Partial<RaviAppManifest>);
    expect(appCommandEscapes(app).map((escape) => escape.site)).toEqual(["operations.fx.build.handoff.command"]);
  });

  it("leaves the {args} placeholder alone: what the caller passes is data, not part of the approved command", () => {
    expect(escapesOf("bun ./cli.ts {args}")).toEqual([]);
  });
});

describe("store install, check, verify and run", () => {
  it("refuses to install a package whose commands name a file outside it", () => {
    const dir = join(work, "pkg-abs");
    writeApp(dir, manifest("pkgabs", `bun ${join(outside, "cli.ts")} list {args} --json`));
    let refusal: AppStoreError | null = null;
    try {
      prepareLocalInstall(dir, { allowCode: true }, ctx);
    } catch (error) {
      refusal = error as AppStoreError;
    }
    expect(refusal?.code).toBe(APP_COMMAND_OUTSIDE_PACKAGE);
    // An install refusal is an input error (exit 1); the run refusal is exit 3.
    expect(refusal?.exitCode).toBe(1);
  });

  it("documents the forms the static check does not see (spec apps/store)", () => {
    expect(escapesOf("node -r/abs/x.js ./cli.js {args}")).toEqual([]);
    expect(escapesOf("bun file:///abs/cli.ts {args}")).toEqual([]);
    expect(escapesOf("env FOO=/abs bun ./cli.ts {args}")).toEqual([]);
    expect(escapesOf("bun ./cli.ts --out=a:/abs {args}")).toEqual([]);
  });

  it("installs and runs the same package once its commands are relative to the app folder", () => {
    const dir = join(work, "pkg-rel");
    writeApp(dir, manifest("pkgrel", "bun ./cli.ts list {args} --json"));
    commitChange(prepareLocalInstall(dir, { allowCode: true }, ctx), ctx);
    const record = discoverAppManifests({ env: ctx.env, cwd: work }).find((entry) => entry.id === "pkgrel")!;
    expect(record.valid).toBe(true);
    expect(storeCode(() => assertStoreAppRunnable(record, ctx.env))).toBeNull();
    expect(verifyInstalled("pkgrel", ctx)[0]?.problems).toEqual([]);
    expect(checkAppManifests("pkgrel", { env: ctx.env, cwd: work })[0]?.ok).toBe(true);
  });

  it("refuses to run, and reports, an install written before this check existed", () => {
    // An existing install: its receipt matches its tree, but a command names the checkout instead of the copy.
    const dir = join(work, "pkg-old");
    writeApp(dir, manifest("pkgold", `bun ${join(outside, "cli.ts")} list {args} --json`));
    const files = checkPackageFiles(readPackageDir(dir));
    const treeHash = packageTreeHash(files);
    const good = join(work, "pkg-old-plan");
    writeApp(good, manifest("pkgold", "bun ./cli.ts list {args} --json"));
    const prepared = prepareLocalInstall(good, { allowCode: true }, ctx);
    commitChange({ files, plan: { ...prepared.plan, treeHash } }, ctx);

    const record = discoverAppManifests({ env: ctx.env, cwd: work }).find((entry) => entry.id === "pkgold")!;
    // Discovery still lists it, so the refusal is the typed one and not a generic invalid manifest.
    expect(record.valid).toBe(true);
    let refusal: AppStoreError | null = null;
    try {
      assertStoreAppRunnable(record, ctx.env);
    } catch (error) {
      refusal = error as AppStoreError;
    }
    expect(refusal?.code).toBe(APP_COMMAND_OUTSIDE_PACKAGE);
    expect(refusal?.exitCode).toBe(3);
    expect(refusal?.message).toContain("bun ./cli.ts");

    const report = verifyInstalled("pkgold", ctx)[0]!;
    expect(report.ok).toBe(false);
    expect(report.problems.join(" ")).toContain("outside the app folder");

    const checked = checkAppManifests("pkgold", { env: ctx.env, cwd: work })[0]!;
    expect(checked.ok).toBe(false);
    expect(checked.errors.join(" ")).toContain("outside the app folder");
  });

  it("verifies one app from its own copy even when another app root cannot be read", () => {
    const dir = join(work, "pkg-iso");
    writeApp(dir, manifest("pkgiso", "bun ./cli.ts list {args} --json"));
    commitChange(prepareLocalInstall(dir, { allowCode: true }, ctx), ctx);
    // A repository root whose `src/apps` is a file: discovery of that root fails with ENOTDIR.
    const brokenRepo = join(work, "broken-repo");
    mkdirSync(join(brokenRepo, "src"), { recursive: true });
    writeFileSync(join(brokenRepo, "package.json"), "{}\n");
    writeFileSync(join(brokenRepo, "src", "apps"), "not a folder\n");
    const isolated = { ...ctx, cwd: brokenRepo };
    expect(() => discoverAppManifests({ env: ctx.env, cwd: brokenRepo })).toThrow();
    const report = verifyInstalled("pkgiso", isolated)[0]!;
    expect(report.ok).toBe(true);
    expect(report.problems).toEqual([]);
  });

  it("refuses a rollback to a kept version whose command names a file outside it", () => {
    // 0.1.0 written before the check (its own tree hash), then 0.2.0 relative: rollback would bring 0.1.0 back.
    const old = join(work, "pkg-rb-old");
    writeApp(old, manifest("pkgrb", `bun ${join(outside, "cli.ts")} list {args} --json`));
    const oldFiles = checkPackageFiles(readPackageDir(old));
    const plan = join(work, "pkg-rb-plan");
    writeApp(plan, manifest("pkgrb", "bun ./cli.ts list {args} --json"));
    const prepared = prepareLocalInstall(plan, { allowCode: true }, ctx);
    commitChange({ files: oldFiles, plan: { ...prepared.plan, treeHash: packageTreeHash(oldFiles) } }, ctx);
    const next = join(work, "pkg-rb-next");
    writeApp(next, { ...manifest("pkgrb", "bun ./cli.ts list {args} --json"), version: "0.2.0" });
    commitChange(prepareLocalInstall(next, { allowCode: true }, ctx), ctx);
    expect(storeCode(() => planRollback("pkgrb", ctx))).toBe(APP_COMMAND_OUTSIDE_PACKAGE);
  });

  it("reports every site that names a file outside the copy, one problem each", () => {
    const old = join(work, "pkg-multi");
    const app = manifest("pkgmulti", `bun ${join(outside, "cli.ts")} list {args} --json`, {
      interfaces: { cli: { command: "bun ./cli.ts", json: true, health: `bun ${join(outside, "cli.ts")} health` } },
    });
    writeApp(old, app);
    const files = checkPackageFiles(readPackageDir(old));
    const plan = join(work, "pkg-multi-plan");
    writeApp(plan, manifest("pkgmulti", "bun ./cli.ts list {args} --json"));
    const prepared = prepareLocalInstall(plan, { allowCode: true }, ctx);
    commitChange({ files, plan: { ...prepared.plan, treeHash: packageTreeHash(files) } }, ctx);
    const problems = verifyInstalled("pkgmulti", ctx)[0]!.problems;
    expect(problems.filter((problem) => problem.includes("outside the app folder"))).toHaveLength(2);
    expect(problems.some((problem) => problem.startsWith("interfaces.cli.health"))).toBe(true);
    expect(problems.some((problem) => problem.startsWith("operations.pkgmulti.list.command"))).toBe(true);
  });

  it("reports each flagged token of one command as its own problem, under the same site", () => {
    const old = join(work, "pkg-tokens");
    writeApp(old, manifest("pkgtok", `bun ${join(outside, "cli.ts")} --config=/etc/x.json list {args}`));
    const files = checkPackageFiles(readPackageDir(old));
    const plan = join(work, "pkg-tokens-plan");
    writeApp(plan, manifest("pkgtok", "bun ./cli.ts list {args} --json"));
    const prepared = prepareLocalInstall(plan, { allowCode: true }, ctx);
    commitChange({ files, plan: { ...prepared.plan, treeHash: packageTreeHash(files) } }, ctx);
    const problems = verifyInstalled("pkgtok", ctx)[0]!.problems.filter((problem) =>
      problem.startsWith("operations.pkgtok.list.command"),
    );
    expect(problems).toHaveLength(2);
  });

  it("checks the tree hash before the command paths, so an edited copy reads as changed", () => {
    const dir = join(work, "pkg-edit");
    writeApp(dir, manifest("pkgedit", "bun ./cli.ts list {args} --json"));
    commitChange(prepareLocalInstall(dir, { allowCode: true }, ctx), ctx);
    const active = join(ctx.env!.RAVI_STATE_DIR!, "apps", "pkgedit");
    writeApp(active, manifest("pkgedit", `bun ${join(outside, "cli.ts")} list {args} --json`));
    const record = discoverAppManifests({ env: ctx.env, cwd: work }).find((entry) => entry.id === "pkgedit")!;
    expect(storeCode(() => assertStoreAppRunnable(record, ctx.env))).toBe("APP_TREE_CHANGED");
  });

  it("judges a repository app by its own origin even when a store install shares its id", () => {
    const dir = join(work, "pkg-shared");
    writeApp(dir, manifest("shared", "bun ./cli.ts list {args} --json"));
    commitChange(prepareLocalInstall(dir, { allowCode: true }, ctx), ctx);
    // A repository root declaring the same id, with a command that names a file outside its folder.
    const repo = join(work, "repo-shared");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "package.json"), "{}\n");
    writeApp(join(repo, "src", "apps", "shared"), manifest("shared", `bun ${join(outside, "cli.ts")} list {args}`));
    const results = checkAppManifests(undefined, { env: ctx.env, cwd: repo });
    const fromRepo = results.find((result) => result.source === "repo" && result.id === "shared")!;
    expect(fromRepo.errors.join(" ")).not.toContain("outside the app folder");
    expect(fromRepo.warnings.join(" ")).toContain("the app store refuses to install it like this");
  });

  it("only warns in apps check for an app the store did not install", () => {
    const sideloaded = join(ctx.env!.RAVI_STATE_DIR!, "apps", "sideload");
    writeApp(sideloaded, manifest("sideload", `bun ${join(outside, "cli.ts")} list {args} --json`));
    const checked = checkAppManifests("sideload", { env: ctx.env, cwd: work })[0]!;
    expect(checked.ok).toBe(true);
    expect(checked.errors).toEqual([]);
    expect(checked.warnings.join(" ")).toContain("the app store refuses to install it like this");
  });
});

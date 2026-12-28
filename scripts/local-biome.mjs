// Only the packages installed for this checkout may supply the executable.
// Looking up "biome" on PATH or via bunx can select an unrelated npm package.
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const name = "@biomejs/biome";
// bun.lock is JSONC. Read the root package resolution, not the semver range.
const lock = readFileSync(join(root, "bun.lock"), "utf8");
const version = lock.match(/^\s*"@biomejs\/biome":\s*\[\s*"@biomejs\/biome@([^"]+)"/m)?.[1];
if (!version) {
  console.error("Cannot find the @biomejs/biome resolution in bun.lock.");
  process.exit(1);
}

function fail(detail) {
  console.error(`Expected local ${name}@${version} (${detail}). Run bun install --frozen-lockfile in this checkout.`);
  process.exit(1);
}

function verify(directory, expected) {
  const pkg = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
  if (pkg.name !== expected || pkg.version !== version) fail(`wrong package or version at ${directory}`);
}

const musl = process.platform === "linux" && !process.report.getReport().header.glibcVersionRuntime;
const cli = `@biomejs/cli-${process.platform}-${process.arch}${musl ? "-musl" : ""}`;
let binary;
try {
  const wrapper = realpathSync(join(root, "node_modules", name));
  verify(wrapper, name);
  // Bun's hoisted and isolated layouts both place native dependencies
  // alongside the resolved wrapper. Never fall back to a parent checkout.
  const native = join(wrapper, "..", "..", cli);
  verify(native, cli);
  binary = join(native, process.platform === "win32" ? "biome.exe" : "biome");
} catch (error) {
  fail(error.message);
}

const result = spawnSync(binary, process.argv.slice(2), { stdio: "inherit" });
if (result.error) fail(result.error.message);
process.exitCode = result.status ?? 1;

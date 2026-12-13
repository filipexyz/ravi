// Review requires external isolation and the trusted review preload. See CONTRIBUTING.md.
import { spawn as bunSpawn } from "bun";
import { spawnSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { isWithin } from "../src/test/state-isolation.js";

const tools = realpathSync(join(import.meta.dir, ".."));
if (Reflect.get(globalThis, Symbol.for("ravi.review.preload")) !== join(tools, "src/test/review-preload.ts")) {
  throw new Error("REVIEW_PRELOAD_REQUIRED: use static review");
}

function refuse(): never {
  throw new Error("REVIEW_TARGET_REFUSED: use static review");
}

const [targetFlag, path, shaFlag, sha, mode, ...args] = process.argv.slice(2);
if (targetFlag !== "--target" || !path || !isAbsolute(path) || shaFlag !== "--sha" || !/^[a-f0-9]{40}$/.test(sha)
  || !args.length || !["test", "cli", "helper"].includes(mode)) refuse();

const target = realpathSync(path);
if (realpathSync(process.cwd()) !== tools || isWithin(target, tools) || isWithin(tools, target)) refuse();

function git(...argv: string[]): string {
  const result = spawnSync("git", ["--literal-pathspecs", ...argv], {
    cwd: target, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10000,
  });
  if (result.status !== 0) refuse();
  return result.stdout.trimEnd();
}

// The runner owns this private, immutable checkout and supplies the expected PR head independently.
function verifyTarget() {
  if (git("rev-parse", "--show-toplevel") !== target || git("rev-parse", "--verify", "HEAD") !== sha ||
    git("status", "--porcelain", "--untracked-files=all", "--ignored=matching")) refuse();
}
verifyTarget();
const file = mode === "cli" ? "src/cli/index.ts" : args.shift()!;
if (isAbsolute(file) || file.startsWith("-") || (mode === "test" && args.length)) refuse();
const entry = resolve(target, file);
if (!isWithin(entry, target) || realpathSync(entry) !== entry || !statSync(entry).isFile()) refuse();
git("ls-files", "--error-unmatch", "--", relative(target, entry));
if (mode === "helper" && !entry.endsWith(".ts")) refuse();

const { withReviewSandbox } = await import("../src/test/review-sandbox.js");
const options = ["--no-env-file", `--config=${join(tools, "scripts/review-bunfig.toml")}`];
const command = mode === "test"
  ? ["test", ...options, "--preload", join(tools, "src/test/state-isolation-preload.ts"), entry]
  : [...options, entry, ...args];

// Own cancellation before the broker starts, through readiness, execution and teardown.
// Keep both handlers installed while cleanup runs, even after a second signal.
const cancellation = new AbortController();
const { signal } = cancellation;
const interrupt = () => cancellation.abort(new Error("SIGINT"));
const terminate = () => cancellation.abort(new Error("SIGTERM"));
process.on("SIGINT", interrupt);
process.on("SIGTERM", terminate);
try {
  const code = await withReviewSandbox(async (env) => {
    verifyTarget();
    const child = bunSpawn([process.execPath, ...command], {
      cwd: target,
      env,
      stdio: ["ignore", "inherit", "inherit"],
    });
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      child.kill("SIGTERM");
      // A helper may handle SIGTERM and stay alive. Only signal the child we spawned.
      escalation = setTimeout(() => child.kill("SIGKILL"), 2000);
    };
    signal.addEventListener("abort", stop, { once: true });
    try {
      return await child.exited;
    } finally {
      signal.removeEventListener("abort", stop);
      if (escalation) clearTimeout(escalation);
    }
  }, signal);
  signal.throwIfAborted();
  process.exitCode = code;
} catch (cause) {
  if (!signal.aborted || cause !== signal.reason) throw cause;
  process.exitCode = signal.reason.message === "SIGINT" ? 130 : 143;
} finally {
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", terminate);
}

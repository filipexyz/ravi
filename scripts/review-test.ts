// Review requires external isolation and the trusted review preload. See CONTRIBUTING.md.
import { spawn as bunSpawn } from "bun";
import { withReviewSandbox } from "../src/test/review-sandbox.js";

const [mode, ...args] = process.argv.slice(2);
if (!args.length || !["test", "cli", "helper"].includes(mode)) {
  throw new Error("Expected test <path>, cli <args> or helper <file.ts> [args]");
}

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
    const entry = mode === "test" ? ["test"] : mode === "cli" ? ["src/cli/index.ts"] : [];
    const child = bunSpawn([process.execPath, "--no-env-file", ...entry, ...args], {
      env,
      stdio: ["inherit", "inherit", "inherit"],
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

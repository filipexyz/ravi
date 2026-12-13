// bun --no-env-file scripts/review-test.ts test <path> | cli <args> | helper <file.ts> [args]
import { spawn as bunSpawn } from "bun";
import { withReviewSandbox } from "../src/test/review-sandbox.js";

const [mode, ...args] = process.argv.slice(2);
if (!args.length || !["test", "cli", "helper"].includes(mode)) {
  throw new Error("Expected test <path>, cli <args> or helper <file.ts> [args]");
}
process.exitCode = await withReviewSandbox(async (env) => {
  const entry = mode === "test" ? ["test"] : mode === "cli" ? ["src/cli/index.ts"] : [];
  const child = bunSpawn([process.execPath, "--no-env-file", ...entry, ...args], {
    env,
    stdio: ["inherit", "inherit", "inherit"],
  });
  const stop = () => child.kill();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    return await child.exited;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
});

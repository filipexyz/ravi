/**
 * Test helper: run a snippet in a CHILD `bun` with a hard timeout, against a real named pipe.
 *
 * A reader that parks on a FIFO never returns; running it in-process would freeze the test runner (or the whole shard).
 * `blocked` is true when the child did not finish in time, so a regression fails in seconds.
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
export const FIFO_CHILD_TIMEOUT_MS = 3000;

export function makeFifo(path: string): void {
  const result = spawnSync("mkfifo", [path]);
  if (result.status !== 0) throw new Error(`mkfifo failed: ${String(result.stderr)}`);
}

export function probeInChild(
  script: string,
  env: Record<string, string>,
): { blocked: boolean; stdout: string; stderr: string } {
  const result = spawnSync("bun", ["-e", script], {
    cwd: ROOT,
    timeout: FIFO_CHILD_TIMEOUT_MS,
    killSignal: "SIGKILL",
    env: { ...process.env, ...env },
  });
  return {
    blocked: result.status === null || result.signal === "SIGKILL" || Boolean(result.error),
    stdout: result.stdout.toString().trim(),
    stderr: result.stderr.toString().trim(),
  };
}

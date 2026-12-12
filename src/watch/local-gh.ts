import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const TERMINATION_GRACE_MS = 250;

export class GhDeadlineError extends Error {}

// Native execFile timeout can accept a late exit(0), and abort can settle
// before the child exits. Own both the deadline and the direct child's close.
export async function runLocalGh(
  executable: string,
  args: string[],
  signal: AbortSignal,
  timeoutMs: number,
): Promise<string> {
  signal.throwIfAborted();
  const deadline = performance.now() + timeoutMs;
  const request = execFileAsync(executable, args, { encoding: "utf8", killSignal: "SIGKILL" });
  const child = request.child;
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  let expired = false;
  let force: ReturnType<typeof setTimeout> | undefined;

  const terminate = () => {
    if (force) return;
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    force = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      // Inherited pipes must not hold close open after the direct child exits.
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, TERMINATION_GRACE_MS);
  };
  const timer = setTimeout(
    () => {
      expired = true;
      terminate();
    },
    Math.max(0, deadline - performance.now()),
  );
  signal.addEventListener("abort", terminate, { once: true });
  child.stdin?.end();
  try {
    const outcome = await request.then(
      ({ stdout }) => ({ stdout }),
      (error: unknown) => ({ error }),
    );
    await closed;
    signal.throwIfAborted();
    if (expired || performance.now() >= deadline) {
      throw new GhDeadlineError(`GitHub watch read exceeded ${timeoutMs} ms`);
    }
    if ("error" in outcome) throw outcome.error;
    return outcome.stdout;
  } finally {
    clearTimeout(timer);
    clearTimeout(force);
    signal.removeEventListener("abort", terminate);
  }
}

import { spawn } from "node:child_process";
import { PUBLICATION_REQUEST_TIMEOUT_MS, PUBLICATION_TIMEOUT_ENV } from "./budget.js";
import { prError } from "./contracts.js";

/** How long a child that exited may leave its output pipes open (held by a detached descendant). */
const PIPE_DRAIN_MS = 5_000;

/** No shell, no synchronous subprocesses in the gateway, bounded output and deadline. */
export function runProcess(
  executable: string,
  args: string[],
  options: {
    cwd?: string;
    input?: string;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    maxBytes?: number;
    /** Deadline of this subprocess; the caller's signal still bounds the whole publication. */
    timeoutMs?: number;
    /** Keep stderr in the output too (git push and its hook write there). */
    captureStderr?: boolean;
    /**
     * Run in its own process group and stop the whole group: git push runs the pre-push hook, whose children
     * (typecheck, tests) would otherwise outlive a killed git and keep its output open.
     */
    processGroup?: boolean;
    /** Keep only the last `maxBytes` of output instead of stopping: a long hook log never fails the push. */
    keepTail?: boolean;
  } = {},
): Promise<{ stdout: Buffer; code: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", options.captureStderr ? "pipe" : "ignore"],
      detached: options.processGroup === true,
    });
    const chunks: Buffer[] = [];
    let size = 0;
    // The first limit to stop the subprocess names the failure: the three are different conditions for the caller.
    let stopped: "deadline" | "request" | "response" | undefined;
    const stop = (limit: "deadline" | "request" | "response") => {
      stopped ??= limit;
      if (options.processGroup && child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch (error) {
          // ESRCH: the whole group, leader included, is already gone. Any other refusal: still stop the leader.
          if ((error as NodeJS.ErrnoException | undefined)?.code !== "ESRCH") child.kill("SIGKILL");
        }
        return;
      }
      child.kill("SIGKILL");
    };
    const requestMs = options.timeoutMs ?? PUBLICATION_REQUEST_TIMEOUT_MS;
    const maxBytes = options.maxBytes ?? 16 * 1024 * 1024;
    const timer = setTimeout(() => stop("request"), requestMs);
    const onAbort = () => stop("deadline");
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) stop("deadline");
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (options.keepTail) {
        chunks.push(chunk);
        while (size > maxBytes && chunks.length > 1) size -= chunks.shift()!.length;
        return;
      }
      if (size > maxBytes) stop("response");
      else chunks.push(chunk);
    };
    child.stdout!.on("data", onData);
    child.stderr?.on("data", onData);
    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };
    child.on("error", () => {
      cleanup();
      reject(prError("PUBLICATION_PROCESS_FAILED", `Could not start ${executable}. Check that it is installed.`));
    });
    // A descendant that left the process group (setsid, a daemonized test helper) can keep stdout or stderr
    // open after the child itself exited; the publication must not wait on it past a short drain.
    let settled = false;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    if (options.processGroup)
      child.on("exit", (code) => {
        drainTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(code);
        }, PIPE_DRAIN_MS);
        drainTimer.unref?.();
      });
    child.on("close", (code) => finish(code));
    function finish(code: number | null) {
      if (settled) return;
      settled = true;
      clearTimeout(drainTimer);
      cleanup();
      if (stopped === "deadline")
        reject(
          prError(
            "PUBLICATION_TIMEOUT",
            "Publication exceeded its time budget; remote effects may need reconciliation.",
            {
              retryable: true,
            },
          ),
        );
      else if (stopped === "request")
        reject(
          prError(
            "PUBLICATION_REQUEST_TIMEOUT",
            `One ${executable} request exceeded its own ${Math.round(requestMs / 1000)}s limit while the publication still had budget left. ` +
              `That limit follows the size of the request; ${PUBLICATION_TIMEOUT_ENV} does not change it. ` +
              "Rerun with the same --expect-sha: a push that already moved the branch is reused.",
            { retryable: true },
          ),
        );
      else if (stopped === "response")
        reject(
          prError(
            "PUBLICATION_RESPONSE_TOO_LARGE",
            `One ${executable} response exceeded the ${Math.round(maxBytes / (1024 * 1024))} MiB output limit. ` +
              `This is not a time budget: ${PUBLICATION_TIMEOUT_ENV} and a plain rerun do not change it.`,
          ),
        );
      else resolve({ stdout: Buffer.concat(chunks), code: code ?? 1 });
    }
    child.stdin!.on("error", () => {});
    child.stdin!.end(options.input);
  });
}

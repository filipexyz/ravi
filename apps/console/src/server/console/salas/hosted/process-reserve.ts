// The supervisor of the room host. One dedicated Resenha process per run, named by the run id the Console reserved
// durably for the request (`roomIdFor`), two private pipes (fd 3 in, fd 4 out) that never mix with logs. No run id
// from the Console, no process: the host never invents an execution.
import { spawn, type ChildProcess } from "node:child_process";
import type { Reserve } from "./channel";

export type ProcessReserveOptions = {
  worker: readonly [string, ...string[]]; // executable and arguments before the reserved run id
  cwd: string; // directory that holds the `voice` package
  env: Record<string, string>; // complete worker environment (no inheritance)
  maxRooms: number;
  roomIdFor: (requestId: string) => string | undefined;
  exitTimeoutMs?: number;
};

const unavailable = () => Error("media unavailable");

function exited(child: ChildProcess) {
  return child.exitCode !== null || child.signalCode !== null;
}

export function processReserve(options: ProcessReserveOptions): Reserve & { active(): number } {
  const { worker, cwd, env, maxRooms, roomIdFor, exitTimeoutMs = 15_000 } = options;
  const live = new Set<ChildProcess>();
  const reserve = (async (scope, signal) => {
    signal.throwIfAborted();
    if (live.size >= maxRooms) throw unavailable();
    const roomId = roomIdFor(scope.requestId);
    if (!roomId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(roomId)) throw unavailable();
    // Bun 1.3.3 can close reused extra stdio fds when a previous subprocess is collected.
    // Let Bun own only stdin/stdout. Remap them before exec so the worker still uses 3/4,
    // logs go to stderr and signals reach the worker directly. Only positional args vary.
    const child = spawn("/bin/sh", ["-c", 'exec "$@" 3<&0 4>&1 </dev/null >&2', "salas", ...worker, roomId], {
      cwd, env: env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "inherit"],
    });
    live.add(child);
    const exit = new Promise<void>(resolve => {
      if (exited(child)) resolve();
      child.once("exit", () => resolve());
      child.once("error", () => resolve());
    });
    void exit.then(() => live.delete(child));
    const { stdin: toWorker, stdout: fromWorker } = child;
    return {
      roomId, fromWorker, toWorker,
      async release(confirmed: boolean) {
        if (!confirmed) child.kill("SIGKILL");
        const timer = setTimeout(() => child.kill("SIGKILL"), confirmed ? exitTimeoutMs : 0);
        try {
          await exit;
        } finally {
          clearTimeout(timer);
        }
        // A clean shutdown is only confirmed by a zero exit after the worker said so.
        if (confirmed && child.exitCode !== 0) throw unavailable();
      },
    };
  }) as Reserve & { active(): number };
  reserve.active = () => live.size;
  return reserve;
}

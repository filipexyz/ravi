import { spawn } from "node:child_process";

/**
 * The child process seam of `SidecarTransport`. The CI drives the transport with a scripted fake of this interface,
 * so no test needs the Go binary.
 */

export interface SidecarExit {
  readonly code: number | null;
  readonly signal: string | null;
}

export interface SidecarProcessHandlers {
  onStdout(chunk: Uint8Array): void;
  onStderr(chunk: Uint8Array): void;
  onExit(exit: SidecarExit): void;
  /** The process could not be started or broke (for example ENOENT). */
  onError(error: Error): void;
}

export interface SidecarProcess {
  readonly pid: number | undefined;
  write(data: string): void;
  /** Closes stdin. The sidecar shuts down when stdin ends. */
  closeInput(): void;
  kill(signal: "SIGTERM" | "SIGKILL"): void;
}

export interface SidecarSpawnSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}

export type SidecarSpawner = (spec: SidecarSpawnSpec, handlers: SidecarProcessHandlers) => SidecarProcess;

/** Variables the sidecar may see. It gets no tokens and no Ravi context. */
const CHILD_ENV_ALLOWLIST = ["PATH", "HOME", "TMPDIR", "TZ", "LANG", "LC_ALL"] as const;

export function sidecarChildEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of CHILD_ENV_ALLOWLIST) {
    const value = source[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

export const spawnSidecarProcess: SidecarSpawner = (spec, handlers) => {
  const child = spawn(spec.command, [...spec.args], { stdio: ["pipe", "pipe", "pipe"], env: spec.env });
  child.stdout.on("data", (chunk: Uint8Array) => handlers.onStdout(chunk));
  child.stderr.on("data", (chunk: Uint8Array) => handlers.onStderr(chunk));
  child.on("exit", (code, signal) => handlers.onExit({ code, signal }));
  child.on("error", (error) => handlers.onError(error));
  // A write after the sidecar exited is an EPIPE; the exit handler already deals with the process going away.
  child.stdin.on("error", () => {});
  return {
    pid: child.pid,
    write(data) {
      if (child.stdin.writable) child.stdin.write(data);
    },
    closeInput() {
      if (!child.stdin.destroyed) child.stdin.end();
    },
    kill(signal) {
      child.kill(signal);
    },
  };
};

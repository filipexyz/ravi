import { spawn } from "node:child_process";

export function spawnDetachedSupervisor(
  invocation: {
    command: string;
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
  },
  logFd?: number,
) {
  return spawn(invocation.command, invocation.args, {
    cwd: invocation.cwd,
    env: invocation.env,
    detached: true,
    stdio: logFd === undefined ? "ignore" : ["ignore", logFd, logFd],
  });
}

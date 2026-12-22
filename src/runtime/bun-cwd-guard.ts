import { basename } from "node:path";

/**
 * Bun reads `bunfig.toml` (with `preload`) and `.env` from the process cwd before it runs anything. A held turn
 * may write its cwd, so a Bun that Ravi starts in a turn's cwd (a hook, a job script, a worker) must never take
 * either from there (security review of #1089, B1). Node reads neither.
 */
export const BUN_CWD_CONFIG_GUARD_ARGS: readonly string[] = ["--no-env-file", "--config=/dev/null"];

/** The runtime argv for `execPath`: the Bun guard flags when it is Bun, nothing otherwise. */
export function guardedRuntimeArgv(execPath: string = process.execPath): string[] {
  return basename(execPath).startsWith("bun") ? [execPath, ...BUN_CWD_CONFIG_GUARD_ARGS] : [execPath];
}

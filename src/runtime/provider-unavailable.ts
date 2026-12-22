import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

export const RUNTIME_PROVIDER_UNAVAILABLE = "RUNTIME_PROVIDER_UNAVAILABLE";

export type RuntimeProviderUnavailableReason = "binary_not_found" | "binary_not_executable";

/**
 * A runtime provider cannot start because its executable is missing or cannot
 * be run. The message and `suggestedAction` are safe for a session or chat: they
 * never carry the resolved path. The original spawn error stays in `cause` for
 * logs and traces only.
 */
export class RuntimeProviderUnavailableError extends Error {
  readonly code = RUNTIME_PROVIDER_UNAVAILABLE;
  readonly provider: string;
  readonly reason: RuntimeProviderUnavailableReason;
  readonly suggestedAction: string;

  constructor(input: { provider: string; reason: RuntimeProviderUnavailableReason; cause?: unknown }) {
    const missing = input.reason === "binary_not_found";
    super(
      missing
        ? `The ${input.provider} runtime is not installed on this host. Please contact the operator.`
        : `The ${input.provider} runtime cannot be executed on this host. Please contact the operator.`,
      input.cause === undefined ? undefined : { cause: input.cause },
    );
    this.name = "RuntimeProviderUnavailableError";
    this.provider = input.provider;
    this.reason = input.reason;
    this.suggestedAction = missing
      ? `Install the ${input.provider} CLI and make sure it is on the daemon PATH (or set the provider command), then retry. Authenticate it afterwards if it asks for a login.`
      : `Fix the permissions of the ${input.provider} CLI so the daemon user can execute it, then retry.`;
  }
}

/** Maps a failed process spawn to the typed error; anything else returns null. */
export function toRuntimeProviderUnavailableError(
  error: unknown,
  provider: string,
): RuntimeProviderUnavailableError | null {
  if (error instanceof RuntimeProviderUnavailableError) return error;
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === "ENOENT")
    return new RuntimeProviderUnavailableError({ provider, reason: "binary_not_found", cause: error });
  if (code === "EACCES" || code === "EPERM" || code === "ENOEXEC") {
    return new RuntimeProviderUnavailableError({ provider, reason: "binary_not_executable", cause: error });
  }
  return null;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw new Error("Cannot inspect the runtime working directory.", { cause: error });
  }
}

const DEFAULT_SPAWN_PATH = "/usr/bin:/bin";

function isExecutableFile(path: string): "ok" | "missing" | "denied" {
  try {
    if (!statSync(path).isFile()) return "missing";
    accessSync(path, constants.X_OK);
    return "ok";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EACCES" ? "denied" : "missing";
  }
}

/**
 * Checks the executable before spawning. Bun reports a missing binary as an
 * async exit code (-2) instead of a typed error, and Node as an `error` event;
 * resolving it up front gives every runtime and platform the same answer.
 */
export function preflightProviderBinary(
  provider: string,
  command: string,
  env?: NodeJS.ProcessEnv,
  cwd?: string,
): void {
  if (process.platform === "win32") return;
  const hasDirectory = command.includes("/");
  const base = cwd ?? process.cwd();
  // Unix spawn falls back to a default search path when the env has no PATH, and an
  // empty PATH component means the working directory.
  const searchPath = env ? (env.PATH ?? DEFAULT_SPAWN_PATH) : (process.env.PATH ?? DEFAULT_SPAWN_PATH);
  const candidates = hasDirectory
    ? [isAbsolute(command) ? command : join(base, command)]
    : searchPath.split(delimiter).map((dir) => join(isAbsolute(dir) ? dir : join(base, dir), command));
  let denied = false;
  for (const candidate of candidates) {
    const state = isExecutableFile(candidate);
    if (state === "ok") return;
    if (state === "denied") denied = true;
  }
  throw new RuntimeProviderUnavailableError({
    provider,
    reason: denied ? "binary_not_executable" : "binary_not_found",
  });
}

/**
 * `spawn` for provider binaries. Bun throws a missing executable synchronously,
 * Node emits it as an `error` event; both end as the same typed error, and the
 * event form is observed so it can never become an uncaught exception.
 */
export function spawnProviderProcess(
  provider: string,
  command: string,
  args: readonly string[],
  options: SpawnOptions,
): ChildProcess {
  if (options.cwd !== undefined && !isDirectory(String(options.cwd))) {
    // Not a missing binary: spawn reports a missing cwd as ENOENT too, so say what it is.
    throw new Error("Cannot start the runtime process: its working directory does not exist.");
  }
  preflightProviderBinary(provider, command, options.env, options.cwd ? String(options.cwd) : undefined);
  let child: ChildProcess;
  try {
    child = spawn(command, args, options);
  } catch (error) {
    throw toRuntimeProviderUnavailableError(error, provider) ?? error;
  }
  // Keep a listener alive for the whole life of the child so a late spawn error
  // is never unhandled; consumers add their own listeners for behavior.
  child.on("error", () => {});
  return child;
}

/** Terminal `turn.failed` fields for a provider that cannot start: typed, final, no path. */
export function providerUnavailableTerminalInput(error: RuntimeProviderUnavailableError) {
  return {
    error: error.message,
    recoverable: false,
    code: error.code,
    suggestedAction: error.suggestedAction,
    rawEvent: { type: "provider.unavailable", provider: error.provider, reason: error.reason },
  };
}

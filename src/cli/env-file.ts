/**
 * Copies `<state dir>/.env` into an env object, with the CLI's precedence: an ordinary CLI keeps a non-empty value
 * the caller already has; a runner (`override`) reloads the managed file over what it inherited. Every value copied
 * is recorded as file-sourced (`ravi-env-file-origin`), and every name the file holds goes into `RAVI_ENV_FILE_KEYS`
 * (names only), which the PM2 filter reads in this process and in every process that inherits the environment.
 *
 * Shared by `src/cli/env.ts` (the full CLI, imported first) and the minimal Codex hook entry
 * (`src/cli/codex-hook-entry.ts`), so both read the installation's settings the same way. Dependency-light on purpose
 * (node built-ins and the shared parser in `runtime/managed-env-values`): both import it before anything else.
 */
import { existsSync, readFileSync } from "node:fs";
import {
  managedNamesOf,
  parseRaviEnvFile,
  RAVI_ENV_FILE_KEYS_ENV,
  recordRaviEnvFileKeys,
} from "../runtime/managed-env-values.js";
import { markRaviEnvFileSourced } from "../runtime/ravi-env-file-origin.js";

export function applyRaviEnvFile(env: NodeJS.ProcessEnv, envFile: string, override: boolean): void {
  if (!existsSync(envFile)) return;
  applyRaviEnvContent(env, readFileSync(envFile, "utf-8"), envFile, override);
}

/** The same, for content the caller already read (the daemon reads the file itself). */
export function applyRaviEnvContent(env: NodeJS.ProcessEnv, content: string, envFile: string, override: boolean): void {
  // The file never writes the recorded list itself: with override it would replace the names already recorded.
  const entries = parseRaviEnvFile(content).filter(([key]) => !managedNamesOf(key).includes(RAVI_ENV_FILE_KEYS_ENV));
  // Every name, including one the caller's own value kept: the filter blanks it by name either way.
  recordRaviEnvFileKeys(
    env,
    entries.map(([key]) => key),
  );
  for (const [key, value] of entries) {
    // A runner restart must reload the managed file over PM2/updater inheritance.
    // Ordinary CLI invocations keep the caller's environment precedence.
    if (override || !env[key]) {
      env[key] = value;
      markRaviEnvFileSourced(env, key, value, envFile);
    }
  }
}

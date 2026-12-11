/**
 * Copies `<state dir>/.env` into an env object, with the CLI's precedence: an ordinary CLI keeps a non-empty value
 * the caller already has; a runner (`override`) reloads the managed file over what it inherited. Every value copied
 * is recorded as file-sourced (`ravi-env-file-origin`).
 *
 * Shared by `src/cli/env.ts` (the full CLI, imported first) and the minimal Codex hook entry
 * (`src/cli/codex-hook-entry.ts`), so both read the installation's settings the same way. Dependency-light on purpose
 * (node built-ins and the shared parser in `runtime/managed-env-values`): both import it before anything else.
 */
import { existsSync, readFileSync } from "node:fs";
import { parseRaviEnvFile } from "../runtime/managed-env-values.js";
import { markRaviEnvFileSourced } from "../runtime/ravi-env-file-origin.js";

export function applyRaviEnvFile(env: NodeJS.ProcessEnv, envFile: string, override: boolean): void {
  if (!existsSync(envFile)) return;
  for (const [key, value] of parseRaviEnvFile(readFileSync(envFile, "utf-8"))) {
    // A runner restart must reload the managed file over PM2/updater inheritance.
    // Ordinary CLI invocations keep the caller's environment precedence.
    if (override || !env[key]) {
      env[key] = value;
      markRaviEnvFileSourced(env, key, value, envFile);
    }
  }
}

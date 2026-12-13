/**
 * Copies `<state dir>/.env` into an env object, with the CLI's precedence: an ordinary CLI keeps a non-empty value
 * the caller already has; a runner (`override`) reloads the managed file over what it inherited. Every value copied
 * is recorded as file-sourced (`ravi-env-file-origin`).
 *
 * Shared by `src/cli/env.ts` (the full CLI, imported first) and the minimal Codex hook entry
 * (`src/cli/codex-hook-entry.ts`), so both read the installation's settings the same way. Keep imports limited to Node built-ins and the launch epoch leaf module.
 * Neither entry should load the supervisor or lock implementation.
 */
import { existsSync, readFileSync } from "node:fs";
import { UPDATE_EPOCH_ENV } from "../runtime/update-epoch.js";
import { markRaviEnvFileSourced } from "../runtime/ravi-env-file-origin.js";

export function applyRaviEnvFile(env: NodeJS.ProcessEnv, envFile: string, override: boolean): void {
  if (!existsSync(envFile)) return;
  const content = readFileSync(envFile, "utf-8");
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const eqIndex = trimmed.indexOf("=");
    if (eqIndex === -1) continue;

    const key = trimmed.slice(0, eqIndex).trim();
    if (key === UPDATE_EPOCH_ENV) continue;
    let value = trimmed.slice(eqIndex + 1).trim();

    // Remove quotes if present
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }

    // A runner restart must reload the managed file over PM2/updater inheritance.
    // Ordinary CLI invocations keep the caller's environment precedence.
    if (override || !env[key]) {
      env[key] = value;
      markRaviEnvFileSourced(env, key, value, envFile);
    }
  }
}

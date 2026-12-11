/**
 * Copies `<state dir>/.env` into an env object, with the CLI's precedence: an ordinary CLI keeps a non-empty value
 * the caller already has; a runner (`override`) reloads the managed file over what it inherited. Every value copied
 * is recorded as file-sourced (`ravi-env-file-origin`).
 *
 * Shared by `src/cli/env.ts` (the full CLI, imported first) and the minimal Codex hook entry
 * (`src/cli/codex-hook-entry.ts`), so both read the installation's settings the same way. Dependency-free on purpose:
 * both import it before anything else.
 */
import { existsSync, readFileSync } from "node:fs";
import { markRaviEnvFileSourced } from "../runtime/ravi-env-file-origin.js";

/**
 * A `ravi connect claude` slot (`RAVI_CLAUDE_<12 hex>`). Kept in sync with `RAVI_CLAUDE_SECRET_KEY_RE` in
 * `runtime/ravi-env-file.ts`; duplicated because this file must stay dependency-free.
 */
const CONNECT_SLOT_RE = /^RAVI_CLAUDE_[0-9A-F]{12}$/;

/**
 * Connect slots never live in a process environment: every child (PM2, a provider process, a tool shell) inherits
 * it, and only the credential resolver needs the value, which it reads from the managed file at resolution time.
 * Drops any slot this process inherited (a shell export, a supervisor that saved an older environment).
 */
export function dropConnectSlots(env: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(env)) if (CONNECT_SLOT_RE.test(key)) delete env[key];
}

export function applyRaviEnvFile(env: NodeJS.ProcessEnv, envFile: string, override: boolean): void {
  dropConnectSlots(env);
  if (!existsSync(envFile)) return;
  const content = readFileSync(envFile, "utf-8");
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const eqIndex = trimmed.indexOf("=");
    if (eqIndex === -1) continue;

    const key = trimmed.slice(0, eqIndex).trim();
    if (CONNECT_SLOT_RE.test(key)) continue;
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

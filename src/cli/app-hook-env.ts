/**
 * The app hook predicates of `app-hook-guard.ts` without its error type, so the minimal Codex hook entry
 * (`codex-hook-entry.ts`) can apply the same guard without loading the CLI contract module.
 */
import { APP_HOOK_PROCESS_ENV } from "../apps/hooks/types.js";

export const APP_HOOK_NO_RAVI_ACCESS_CODE = "APP_HOOK_NO_RAVI_ACCESS";
export const APP_HOOK_NO_RAVI_ACCESS_MESSAGE = "An app hook without its own context key cannot call Ravi.";

export function runsInsideAppHook(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[APP_HOOK_PROCESS_ENV]?.trim() === "1";
}

/** Inside an app hook and without the hook's own context key: the CLI must refuse before any command runs. */
export function runsInsideAppHookWithoutKey(env: NodeJS.ProcessEnv = process.env): boolean {
  return runsInsideAppHook(env) && !env.RAVI_CONTEXT_KEY?.trim();
}

/**
 * The `hooks` block of `ravi.app.json` (spec apps/hooks): checked by `apps check` without running anything, and read
 * by the runtime. A hook names an operation of the same manifest; that operation is reserved for the runtime.
 */
import type { RaviAppManifest, RaviAppManifestRecord } from "../types.js";
import {
  APP_HOOK_NAMES,
  APP_PROMPT_HOOK_DEFAULT_ORDER,
  APP_PROMPT_HOOK_DEFAULT_TIMEOUT_MS,
  APP_PROMPT_HOOK_MAX_TIMEOUT_MS,
  type AppPromptHookDeclaration,
} from "./types.js";

/** Hooks the design names for later versions: declaring them now is refused, not silently ignored. */
const LATER_HOOKS = new Set(["toolBefore", "toolAfter"]);

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function operationsOf(manifest: RaviAppManifest): Record<string, unknown> {
  return isObject(manifest.operations) ? manifest.operations : {};
}

/** Errors for the `hooks` block; empty when it is absent or valid. */
export function validateAppHooks(manifest: RaviAppManifest): string[] {
  const hooks = manifest.hooks;
  if (hooks === undefined) return [];
  if (!isObject(hooks)) return ["hooks must be an object when present."];
  const errors: string[] = [];
  for (const [name, value] of Object.entries(hooks)) {
    if (LATER_HOOKS.has(name)) {
      errors.push(`hooks.${name} is not supported yet; only hooks.prompt runs in this version.`);
      continue;
    }
    if (!(APP_HOOK_NAMES as readonly string[]).includes(name)) {
      errors.push(`Unknown hook: hooks.${name}. Known hooks: ${APP_HOOK_NAMES.join(", ")}.`);
      continue;
    }
    if (!isObject(value)) {
      errors.push(`hooks.${name} must be an object with an operation.`);
      continue;
    }
    for (const key of Object.keys(value)) {
      if (!["operation", "timeoutMs", "order", "context"].includes(key))
        errors.push(`Unknown key hooks.${name}.${key}.`);
    }
    if (value.context !== undefined) {
      if (typeof value.context !== "boolean") {
        errors.push(`hooks.${name}.context must be true or false.`);
      } else if (value.context) {
        const allow = isObject(manifest.context) ? manifest.context.allow : undefined;
        if (!Array.isArray(allow) || allow.length === 0) {
          errors.push(
            `hooks.${name}.context needs context.allow: the hook's key is cut to it, so an empty list would give nothing.`,
          );
        }
      }
    }
    const operationId = typeof value.operation === "string" ? value.operation.trim() : "";
    if (!operationId) {
      errors.push(`hooks.${name}.operation must name an operation of this manifest.`);
    } else {
      const operation = operationsOf(manifest)[operationId];
      if (!isObject(operation)) {
        errors.push(`hooks.${name}.operation ${operationId} is not declared in operations.`);
      } else {
        if (operation.interface !== "cli") {
          errors.push(`hooks.${name}.operation ${operationId} must be a cli operation in this version.`);
        } else if (typeof operation.command !== "string" || !operation.command.trim()) {
          errors.push(`hooks.${name}.operation ${operationId} must declare command.`);
        }
        if (operation.mutating === true) {
          errors.push(`hooks.${name}.operation ${operationId} must not be mutating: a hook only returns text.`);
        }
      }
    }
    if (value.timeoutMs !== undefined) {
      const timeout = value.timeoutMs;
      if (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout < 1) {
        errors.push(`hooks.${name}.timeoutMs must be a positive integer.`);
      } else if (timeout > APP_PROMPT_HOOK_MAX_TIMEOUT_MS) {
        errors.push(`hooks.${name}.timeoutMs must be at most ${APP_PROMPT_HOOK_MAX_TIMEOUT_MS}.`);
      }
    }
    if (value.order !== undefined) {
      const order = value.order;
      if (typeof order !== "number" || !Number.isInteger(order) || order < 0 || order > 1_000_000) {
        errors.push(`hooks.${name}.order must be an integer from 0 to 1000000.`);
      }
    }
  }
  return errors;
}

/** The prompt hook of a valid manifest, or null. */
export function promptHookOf(record: RaviAppManifestRecord): AppPromptHookDeclaration | null {
  const manifest = record.manifest;
  if (!record.valid || !manifest || !isObject(manifest.hooks)) return null;
  const prompt = manifest.hooks.prompt;
  if (!isObject(prompt) || typeof prompt.operation !== "string" || !prompt.operation.trim()) return null;
  return {
    operation: prompt.operation.trim(),
    timeoutMs: typeof prompt.timeoutMs === "number" ? prompt.timeoutMs : APP_PROMPT_HOOK_DEFAULT_TIMEOUT_MS,
    order: typeof prompt.order === "number" ? prompt.order : APP_PROMPT_HOOK_DEFAULT_ORDER,
    context: prompt.context === true,
  };
}

/** The command the prompt hook runs, as written in the manifest (trimmed), or "" when it declares none. */
export function promptHookCommand(record: RaviAppManifestRecord): string {
  const hook = promptHookOf(record);
  const operations = record.manifest?.operations;
  if (!hook || !isObject(operations)) return "";
  const operation = operations[hook.operation];
  return isObject(operation) && typeof operation.command === "string" ? operation.command.trim() : "";
}

/** Whether `operationId` is reserved for one of the app's hooks: it never runs as `ravi <app> <op>`. */
export function isAppHookOperation(record: RaviAppManifestRecord, operationId: string): boolean {
  const hooks = record.manifest?.hooks;
  if (!isObject(hooks)) return false;
  return Object.values(hooks).some((hook) => isObject(hook) && hook.operation === operationId);
}

/** The hook names a manifest declares (whatever their validity), for `apps hooks list` and the check output. */
export function declaredHookNames(record: RaviAppManifestRecord): string[] {
  const hooks = record.manifest?.hooks;
  return isObject(hooks) ? Object.keys(hooks) : [];
}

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
  APP_TOOL_BEFORE_HOOK_DEFAULT_TIMEOUT_MS,
  APP_TOOL_BEFORE_HOOK_MAX_TIMEOUT_MS,
  APP_TOOL_MATCH_PATTERN,
  type AppHookName,
  type AppPromptHookDeclaration,
  type AppToolBeforeHookDeclaration,
} from "./types.js";

/** Hooks the design names for later versions: declaring them now is refused, not silently ignored. */
const LATER_HOOKS = new Set(["toolAfter"]);

const HOOK_KEYS: Record<AppHookName, readonly string[]> = {
  prompt: ["operation", "timeoutMs", "order"],
  toolBefore: ["operation", "timeoutMs", "order", "match"],
};

const HOOK_MAX_TIMEOUT_MS: Record<AppHookName, number> = {
  prompt: APP_PROMPT_HOOK_MAX_TIMEOUT_MS,
  toolBefore: APP_TOOL_BEFORE_HOOK_MAX_TIMEOUT_MS,
};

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
      errors.push(`hooks.${name} is not supported yet; hooks.prompt and hooks.toolBefore run in this version.`);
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
    const hookName = name as AppHookName;
    for (const key of Object.keys(value)) {
      if (!HOOK_KEYS[hookName].includes(key)) errors.push(`Unknown key hooks.${name}.${key}.`);
    }
    if (hookName === "toolBefore" && value.match !== undefined) errors.push(...validateToolMatch(value.match));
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
      } else if (timeout > HOOK_MAX_TIMEOUT_MS[hookName]) {
        errors.push(`hooks.${name}.timeoutMs must be at most ${HOOK_MAX_TIMEOUT_MS[hookName]}.`);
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

function validateToolMatch(match: unknown): string[] {
  if (!isObject(match)) return ["hooks.toolBefore.match must be an object with tools."];
  const errors: string[] = [];
  for (const key of Object.keys(match)) {
    if (key !== "tools") errors.push(`Unknown key hooks.toolBefore.match.${key}.`);
  }
  const tools = match.tools;
  if (!Array.isArray(tools) || tools.length === 0) {
    errors.push(
      "hooks.toolBefore.match.tools must be a non-empty array of tool names (or leave match out for every tool).",
    );
    return errors;
  }
  for (const [index, tool] of tools.entries()) {
    if (typeof tool !== "string" || !APP_TOOL_MATCH_PATTERN.test(tool)) {
      errors.push(
        `hooks.toolBefore.match.tools[${index}] must be a canonical tool name, "*", or a prefix ending in "*" (e.g. "Bash", "mcp__ravi__*").`,
      );
    }
  }
  return errors;
}

/** The tool-before hook of a valid manifest, or null. */
export function toolBeforeHookOf(record: RaviAppManifestRecord): AppToolBeforeHookDeclaration | null {
  const manifest = record.manifest;
  if (!record.valid || !manifest || !isObject(manifest.hooks)) return null;
  const hook = manifest.hooks.toolBefore;
  if (!isObject(hook) || typeof hook.operation !== "string" || !hook.operation.trim()) return null;
  const tools =
    isObject(hook.match) && Array.isArray(hook.match.tools)
      ? hook.match.tools.filter((tool): tool is string => typeof tool === "string")
      : null;
  return {
    operation: hook.operation.trim(),
    timeoutMs: typeof hook.timeoutMs === "number" ? hook.timeoutMs : APP_TOOL_BEFORE_HOOK_DEFAULT_TIMEOUT_MS,
    order: typeof hook.order === "number" ? hook.order : APP_PROMPT_HOOK_DEFAULT_ORDER,
    tools: tools && tools.length > 0 ? tools : null,
  };
}

/** The command the tool-before hook runs, as written in the manifest (trimmed), or "" when it declares none. */
export function toolBeforeHookCommand(record: RaviAppManifestRecord): string {
  const hook = toolBeforeHookOf(record);
  const operations = record.manifest?.operations;
  if (!hook || !isObject(operations)) return "";
  const operation = operations[hook.operation];
  return isObject(operation) && typeof operation.command === "string" ? operation.command.trim() : "";
}

/** Whether a tool-before hook wants to see `canonical` (exact name, `*`, or `prefix*`). */
export function toolBeforeMatches(hook: Pick<AppToolBeforeHookDeclaration, "tools">, canonical: string): boolean {
  if (!hook.tools) return true;
  return hook.tools.some((pattern) =>
    pattern === "*" ? true : pattern.endsWith("*") ? canonical.startsWith(pattern.slice(0, -1)) : pattern === canonical,
  );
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

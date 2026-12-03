/**
 * The `hooks` block of `ravi.app.json` (spec apps/hooks): checked by `apps check` without running anything, and read
 * by the runtime. A hook names an operation of the same manifest; that operation is reserved for the runtime.
 */
import { isSafeScriptPath } from "../script-sandbox.js";
import type { RaviAppManifest, RaviAppManifestRecord } from "../types.js";
import {
  APP_HOOK_NAMES,
  APP_PROMPT_HOOK_DEFAULT_ORDER,
  APP_PROMPT_HOOK_DEFAULT_TIMEOUT_MS,
  APP_PROMPT_HOOK_MAX_TIMEOUT_MS,
  APP_TOOL_AFTER_HOOK_DEFAULT_TIMEOUT_MS,
  APP_TOOL_AFTER_HOOK_MAX_TIMEOUT_MS,
  APP_TOOL_AFTER_MAX_PATTERN_LENGTH,
  APP_TOOL_AFTER_MAX_TOOL_PATTERNS,
  APP_TOOL_BEFORE_HOOK_DEFAULT_TIMEOUT_MS,
  APP_TOOL_BEFORE_HOOK_MAX_TIMEOUT_MS,
  APP_TOOL_MATCH_PATTERN,
  type AppPromptHookDeclaration,
  type AppToolAfterHookDeclaration,
  type AppToolBeforeHookDeclaration,
} from "./types.js";

/** Hooks the design names for later versions: declaring them now is refused, not silently ignored. */
const LATER_HOOKS = new Set<string>();

/**
 * The keys each hook accepts: `toolBefore` decides in order, so it has `order`; `toolAfter` answers nothing, so it has
 * none. Both pick tools with `match`.
 */
const HOOK_KEYS: Record<string, readonly string[]> = {
  prompt: ["operation", "timeoutMs", "order", "context"],
  toolBefore: ["operation", "timeoutMs", "order", "match"],
  toolAfter: ["operation", "timeoutMs", "match"],
};

const MAX_TIMEOUT_MS: Record<string, number> = {
  prompt: APP_PROMPT_HOOK_MAX_TIMEOUT_MS,
  toolBefore: APP_TOOL_BEFORE_HOOK_MAX_TIMEOUT_MS,
  toolAfter: APP_TOOL_AFTER_HOOK_MAX_TIMEOUT_MS,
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
      errors.push(
        `hooks.${name} is not supported yet; hooks.prompt, hooks.toolBefore and hooks.toolAfter run in this version.`,
      );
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
      if (!(HOOK_KEYS[name] ?? []).includes(key)) errors.push(`Unknown key hooks.${name}.${key}.`);
    }
    if (name === "prompt" && value.context !== undefined) {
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
        if (operation.interface === "cli") {
          if (typeof operation.command !== "string" || !operation.command.trim()) {
            errors.push(`hooks.${name}.operation ${operationId} must declare command.`);
          }
        } else if (operation.interface === "script") {
          if (
            typeof operation.script !== "string" ||
            !isSafeScriptPath(operation.script) ||
            !operation.script.endsWith(".js")
          ) {
            errors.push(
              `hooks.${name}.operation ${operationId} must declare script as a .js file path inside the package.`,
            );
          }
          if (operation.handoff !== undefined || operation.input !== undefined) {
            errors.push(
              `hooks.${name}.operation ${operationId} must not declare handoff or input: a script hook only returns text.`,
            );
          }
          if (name === "prompt" && value.context === true) {
            errors.push(
              `hooks.${name}.context needs a command operation: a script runs in the sandbox, which has no way to use a context key, so none is issued.`,
            );
          }
        } else {
          errors.push(`hooks.${name}.operation ${operationId} must be a cli or a script operation.`);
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
      } else if (timeout > (MAX_TIMEOUT_MS[name] ?? APP_PROMPT_HOOK_MAX_TIMEOUT_MS)) {
        errors.push(
          `hooks.${name}.timeoutMs must be at most ${MAX_TIMEOUT_MS[name] ?? APP_PROMPT_HOOK_MAX_TIMEOUT_MS}.`,
        );
      }
    }
    if ((name === "prompt" || name === "toolBefore") && value.order !== undefined) {
      const order = value.order;
      if (typeof order !== "number" || !Number.isInteger(order) || order < 0 || order > 1_000_000) {
        errors.push(`hooks.${name}.order must be an integer from 0 to 1000000.`);
      }
    }
    if (name === "toolAfter" && value.match !== undefined) errors.push(...validateToolMatch(value.match));
    if (name === "toolBefore" && value.match !== undefined) errors.push(...validateToolBeforeMatch(value.match));
  }
  return errors;
}

/** Errors of `hooks.toolAfter.match`: `{ tools: [name or prefix*] }`. */
function validateToolMatch(match: unknown): string[] {
  if (!isObject(match)) return ["hooks.toolAfter.match must be an object like { tools: [...] }."];
  const errors: string[] = [];
  for (const key of Object.keys(match)) {
    if (key !== "tools") errors.push(`Unknown key hooks.toolAfter.match.${key}.`);
  }
  const tools = match.tools;
  if (tools === undefined) return errors;
  if (!Array.isArray(tools) || tools.length === 0) {
    errors.push(
      "hooks.toolAfter.match.tools must be a non-empty array of tool names (leave match out for every tool).",
    );
    return errors;
  }
  if (tools.length > APP_TOOL_AFTER_MAX_TOOL_PATTERNS) {
    errors.push(
      `hooks.toolAfter.match.tools has ${tools.length} entries; at most ${APP_TOOL_AFTER_MAX_TOOL_PATTERNS}.`,
    );
  }
  for (const [index, entry] of tools.entries()) {
    if (typeof entry !== "string" || !entry.trim() || entry.trim().length > APP_TOOL_AFTER_MAX_PATTERN_LENGTH) {
      errors.push(
        `hooks.toolAfter.match.tools[${index}] must be a tool name of 1 to ${APP_TOOL_AFTER_MAX_PATTERN_LENGTH} characters.`,
      );
    } else if (entry.includes("*") && !(entry.endsWith("*") && entry.indexOf("*") === entry.length - 1)) {
      errors.push(`hooks.toolAfter.match.tools[${index}] may use * only as the last character (a prefix).`);
    }
  }
  return errors;
}

function validateToolBeforeMatch(match: unknown): string[] {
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

/** The prompt hook of a valid manifest, or null. */
export function promptHookOf(record: RaviAppManifestRecord): AppPromptHookDeclaration | null {
  const manifest = record.manifest;
  if (!record.valid || !manifest || !isObject(manifest.hooks)) return null;
  const prompt = manifest.hooks.prompt;
  if (!isObject(prompt) || typeof prompt.operation !== "string" || !prompt.operation.trim()) return null;
  const operationId = prompt.operation.trim();
  const operation = operationsOf(manifest)[operationId];
  const isScript = isObject(operation) && operation.interface === "script";
  return {
    operation: operationId,
    interface: isScript ? "script" : "cli",
    script: isScript && typeof operation.script === "string" ? operation.script : null,
    timeoutMs: typeof prompt.timeoutMs === "number" ? prompt.timeoutMs : APP_PROMPT_HOOK_DEFAULT_TIMEOUT_MS,
    order: typeof prompt.order === "number" ? prompt.order : APP_PROMPT_HOOK_DEFAULT_ORDER,
    context: prompt.context === true,
  };
}

/**
 * What an app's hooks are, as one short line per hook: the operation, how it runs, its time and order. The store keeps
 * it in the app's grants, so adding a hook, dropping it or changing any of this reads as a change of grants: the
 * exposure is cleared and the owner allows the app again after seeing it.
 *
 * With `scriptSha256`, a script hook's line also carries the sha256 of the script's content (`sandbox:<path>@sha256:<hex>`,
 * `@sha256:none` when the package has no such file): a version that changes only what the script does then reads as a
 * change of grants too, and the exposure is cleared. The store passes it; a caller without the package leaves it out.
 */
export function hookGrantsOf(
  manifest: RaviAppManifest,
  scriptSha256?: (scriptPath: string) => string | null,
): Record<string, string> {
  const hooks = manifest.hooks;
  if (!isObject(hooks)) return {};
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(hooks)) {
    if (!isObject(value) || typeof value.operation !== "string") continue;
    const operationId = value.operation.trim();
    const operation = operationsOf(manifest)[operationId];
    let runs = "unknown";
    if (isObject(operation) && operation.interface === "script") {
      const script = String(operation.script ?? "");
      runs = `sandbox:${script}`;
      if (scriptSha256) runs += `@sha256:${scriptSha256(script) ?? "none"}`;
    } else if (isObject(operation) && typeof operation.command === "string") runs = operation.command.trim();
    const timeout = typeof value.timeoutMs === "number" ? value.timeoutMs : APP_PROMPT_HOOK_DEFAULT_TIMEOUT_MS;
    const order = typeof value.order === "number" ? value.order : APP_PROMPT_HOOK_DEFAULT_ORDER;
    // A hook that asks for its own key to call Ravi is part of what the owner approves: flipping it changes the grants.
    const key = value.context === true ? ", own key" : "";
    out[name] = `${operationId}: ${runs} (${timeout} ms, order ${order}${key})`;
  }
  return out;
}

/** The `toolAfter` hook of a valid manifest, or null. */
export function toolAfterHookOf(record: RaviAppManifestRecord): AppToolAfterHookDeclaration | null {
  const manifest = record.manifest;
  if (!record.valid || !manifest || !isObject(manifest.hooks)) return null;
  const hook = manifest.hooks.toolAfter;
  if (!isObject(hook) || typeof hook.operation !== "string" || !hook.operation.trim()) return null;
  const tools = isObject(hook.match) && Array.isArray(hook.match.tools) ? hook.match.tools : [];
  return {
    operation: hook.operation.trim(),
    timeoutMs: typeof hook.timeoutMs === "number" ? hook.timeoutMs : APP_TOOL_AFTER_HOOK_DEFAULT_TIMEOUT_MS,
    tools: tools.filter((entry): entry is string => typeof entry === "string").map((entry) => entry.trim()),
  };
}

/** Whether `toolName` (the name the provider reported and the name the core resolves) is one the app asked to see. */
export function toolAfterMatches(hook: AppToolAfterHookDeclaration, names: readonly string[]): boolean {
  if (hook.tools.length === 0) return true;
  return hook.tools.some((pattern) =>
    names.some((name) => (pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : name === pattern)),
  );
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

/** Whether a tool-before hook wants to see `canonical` (exact name, `*`, or `prefix*`). */
export function toolBeforeMatches(hook: Pick<AppToolBeforeHookDeclaration, "tools">, canonical: string): boolean {
  if (!hook.tools) return true;
  return hook.tools.some((pattern) =>
    pattern === "*" ? true : pattern.endsWith("*") ? canonical.startsWith(pattern.slice(0, -1)) : pattern === canonical,
  );
}

/** The command the tool-before hook runs, as written in the manifest (trimmed), or "" when it declares none. */
export function toolBeforeHookCommand(record: RaviAppManifestRecord): string {
  const hook = toolBeforeHookOf(record);
  const operations = record.manifest?.operations;
  if (!hook || !isObject(operations)) return "";
  const operation = operations[hook.operation];
  return isObject(operation) && typeof operation.command === "string" ? operation.command.trim() : "";
}

/** What the prompt hook runs: the command as written in the manifest (trimmed), `sandbox:<script>` for a script hook, or "" when it declares none. */
export function promptHookCommand(record: RaviAppManifestRecord): string {
  const hook = promptHookOf(record);
  const operations = record.manifest?.operations;
  if (!hook || !isObject(operations)) return "";
  const operation = operations[hook.operation];
  if (hook.interface === "script") return `sandbox:${hook.script ?? ""}`;
  return isObject(operation) && typeof operation.command === "string" ? operation.command.trim() : "";
}

/** The command the toolAfter hook runs, as written in the manifest (trimmed), or "" when it declares none. */
export function toolAfterHookCommand(record: RaviAppManifestRecord): string {
  const hook = toolAfterHookOf(record);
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

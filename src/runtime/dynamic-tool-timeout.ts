/**
 * The host time limits of native tool calls. Kept apart from host-services so
 * the native-tools server reads them without importing the runtime.
 */

/** Host limit for one native tool call. `apps_run` gets more room than the other tools. */
export const DYNAMIC_TOOL_DEFAULT_TIMEOUT_MS = 60_000;
export const DYNAMIC_TOOL_TIMEOUT_MS_BY_NAME: Readonly<Record<string, number>> = Object.freeze({
  apps_run: 120_000,
});

/** The largest limit any native tool has: the server limit the model runtime applies must stay above it. */
export const DYNAMIC_TOOL_MAX_TIMEOUT_MS = Math.max(
  DYNAMIC_TOOL_DEFAULT_TIMEOUT_MS,
  ...Object.values(DYNAMIC_TOOL_TIMEOUT_MS_BY_NAME),
);

export function dynamicToolTimeoutMs(toolName: string): number {
  return DYNAMIC_TOOL_TIMEOUT_MS_BY_NAME[toolName] ?? DYNAMIC_TOOL_DEFAULT_TIMEOUT_MS;
}

export class DynamicToolTimeoutError extends Error {
  readonly toolName: string;
  readonly timeoutMs: number;
  constructor(toolName: string, timeoutMs: number) {
    super(
      `Dynamic tool ${toolName} timed out after ${timeoutMs}ms. The operation was not cancelled and may have run: ` +
        "check its effect before calling it again.",
    );
    this.name = "DynamicToolTimeoutError";
    this.toolName = toolName;
    this.timeoutMs = timeoutMs;
  }
}

export interface DynamicToolTimers {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const REAL_TIMERS: DynamicToolTimers = {
  set: (callback, ms) => setTimeout(callback, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Races the handler against the tool's limit. The limit does not cancel the handler. */
export async function withDynamicToolTimeout<T>(
  toolName: string,
  run: () => Promise<T>,
  timers: DynamicToolTimers = REAL_TIMERS,
): Promise<T> {
  const timeoutMs = dynamicToolTimeoutMs(toolName);
  let handle: unknown;
  const timeoutError = new Promise<never>((_, reject) => {
    handle = timers.set(() => reject(new DynamicToolTimeoutError(toolName, timeoutMs)), timeoutMs);
  });
  try {
    return await Promise.race([run(), timeoutError]);
  } finally {
    timers.clear(handle);
  }
}

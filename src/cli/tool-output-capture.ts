/**
 * Per-call capture of what a command prints while it runs as a tool.
 *
 * A command renders through `console.log` / `console.error`. Several tool
 * calls can run at once in the daemon (different sessions, a call the host
 * timed out that is still running), so the output is kept per call in an
 * AsyncLocalStorage: a line goes to the call whose async context printed it,
 * and a line printed outside any call goes to the real console. The console is
 * wrapped while at least one call runs and restored when the last one ends.
 */

import { AsyncLocalStorage } from "node:async_hooks";

const sink = new AsyncLocalStorage<string[]>();

let active = 0;
let original: { log: typeof console.log; error: typeof console.error } | null = null;
let wrapper: { log: typeof console.log; error: typeof console.error } | null = null;

function render(args: unknown[]): string {
  return args.map(String).join(" ");
}

function install(): void {
  active += 1;
  if (active > 1) return;
  const real = { log: console.log, error: console.error };
  const log = (...args: unknown[]) => {
    const output = sink.getStore();
    if (output) output.push(render(args));
    else real.log.apply(console, args);
  };
  const error = (...args: unknown[]) => {
    const output = sink.getStore();
    if (output) output.push(`[ERROR] ${render(args)}`);
    else real.error.apply(console, args);
  };
  original = real;
  wrapper = { log, error };
  console.log = log;
  console.error = error;
}

function release(): void {
  active -= 1;
  if (active > 0) return;
  // Restore only what this module installed: a console someone replaced meanwhile is theirs.
  if (original && wrapper) {
    if (console.log === wrapper.log) console.log = original.log;
    if (console.error === wrapper.error) console.error = original.error;
  }
  original = null;
  wrapper = null;
}

/** Runs `run` with everything it prints, in its own async context, appended to `output`. */
export async function captureToolOutput<T>(output: string[], run: () => Promise<T>): Promise<T> {
  install();
  try {
    return await sink.run(output, run);
  } finally {
    release();
  }
}

/** How many tool calls are capturing right now (for tests). */
export function activeToolOutputCaptures(): number {
  return active;
}

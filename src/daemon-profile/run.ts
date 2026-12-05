/**
 * `ravi daemon profile`: what the daemon's main thread did during a window.
 *
 * Three views of the same window, each with a known blind spot, read together:
 * - the event loop's own lag (how late a 100 ms timer fired) and the process CPU share;
 * - the router database time by statement and call site (exact, every statement is timed);
 * - JavaScript sampling (`sampler.ts`): which native call was on top of the stack (`openSync`, `readFileSync`, a
 *   SQLite step...) and which JavaScript function was running, resolved to its source file (`frames.ts`).
 * Nothing in the report carries a value, a payload or a secret: statements are normalized, frames are code locations.
 */

import { createQueryTimeWindow, type QueryTimeReport, type QueryTimeWindow } from "../db/query-time-window.js";
import { type FrameLocation, resolveFrame } from "./frames.js";
import type { JscTrace, JsSampler } from "./sampler.js";

export const PROFILE_DEFAULT_SECONDS = 15;
export const PROFILE_MAX_SECONDS = 60;
const LAG_PROBE_MS = 100;
const TOP = 10;
const UNKNOWN_SOURCE = 0xffffffff;

export interface ProfileEntry {
  name: string;
  samples: number;
  share: number;
}

export interface ProfileFrameEntry {
  at: string;
  resolved: boolean;
  samples: number;
  share: number;
}

export interface DaemonProfileReport {
  forMs: number;
  loop: { maxLagMs: number; lateTicks: number; probes: number };
  cpuShare: number | null;
  sql: QueryTimeReport;
  js: {
    samples: number;
    /** When sampling started; it stays on until the daemon restarts (about 7% of the main thread). */
    samplerActiveSince: number | null;
    /** The native call on top of the stack (file opens, reads, SQLite, JSON). */
    native: ProfileEntry[];
    /** The innermost JavaScript function of each sample, with its source file. */
    frames: ProfileFrameEntry[];
  };
}

export interface DaemonProfileDependencies {
  sampler: JsSampler & { ensureStarted(): Promise<void> };
  queryTime: QueryTimeWindow;
  sleep: (ms: number) => Promise<void>;
  now?: () => number;
  cpuUsage?: () => { user: number; system: number };
  setProbe?: (fn: () => void, ms: number) => unknown;
  clearProbe?: (handle: unknown) => void;
  resolve?: (frame: { name: string; line: number; column: number }, url: string | undefined) => FrameLocation;
}

export function clampProfileSeconds(seconds: number | undefined): number {
  const value = seconds === undefined || !Number.isFinite(seconds) ? PROFILE_DEFAULT_SECONDS : seconds;
  return Math.min(PROFILE_MAX_SECONDS, Math.max(1, Math.round(value)));
}

function isNativeFrame(frame: { sourceID: number; line: number }): boolean {
  return frame.sourceID === UNKNOWN_SOURCE || frame.sourceID < 0 || frame.line === UNKNOWN_SOURCE;
}

function rank<T extends { samples: number }>(counts: Map<string, T>, total: number): Array<T & { share: number }> {
  return [...counts.values()]
    .sort((a, b) => b.samples - a.samples)
    .slice(0, TOP)
    .map((entry) => ({ ...entry, share: total > 0 ? Math.round((entry.samples / total) * 1000) / 1000 : 0 }));
}

export function summarizeTraces(
  traces: JscTrace[],
  sources: Map<number, string>,
  resolve: NonNullable<DaemonProfileDependencies["resolve"]> = resolveFrame,
): DaemonProfileReport["js"] {
  const native = new Map<string, { name: string; samples: number }>();
  const frames = new Map<string, { at: string; resolved: boolean; samples: number }>();
  for (const trace of traces) {
    const top = trace.frames[0];
    if (top && isNativeFrame(top) && top.name) {
      const entry = native.get(top.name) ?? { name: top.name, samples: 0 };
      entry.samples += 1;
      native.set(top.name, entry);
    }
    const js = trace.frames.find((frame) => !isNativeFrame(frame));
    if (js) {
      const location = resolve(js, sources.get(js.sourceID));
      const entry = frames.get(location.at) ?? { ...location, samples: 0 };
      entry.samples += 1;
      frames.set(location.at, entry);
    }
  }
  return {
    samples: traces.length,
    samplerActiveSince: null,
    native: rank(native, traces.length),
    frames: rank(frames, traces.length),
  };
}

export async function runDaemonProfile(forMs: number, deps: DaemonProfileDependencies): Promise<DaemonProfileReport> {
  const now = deps.now ?? Date.now;
  const cpuUsage = deps.cpuUsage ?? (() => process.cpuUsage());
  const setProbe = deps.setProbe ?? ((fn, ms) => setInterval(fn, ms));
  const clearProbe = deps.clearProbe ?? ((handle) => clearInterval(handle as ReturnType<typeof setInterval>));

  await deps.sampler.ensureStarted();
  const release = deps.sampler.hold();
  const window = createQueryTimeWindow(now);
  // The run's window records only what the router times: when the router does not time statements, its report says
  // "not measured" instead of an empty list that reads as "no database time".
  window.setRecording(deps.queryTime.report(0).recording);
  const untap = deps.queryTime.tap(window);
  let maxLagMs = 0;
  let lateTicks = 0;
  let probes = 0;
  let expected = now() + LAG_PROBE_MS;
  const probe = setProbe(() => {
    const at = now();
    const lag = Math.max(0, at - expected);
    probes += 1;
    if (lag > 0) maxLagMs = Math.max(maxLagMs, lag);
    if (lag >= 500) lateTicks += 1;
    expected = at + LAG_PROBE_MS;
  }, LAG_PROBE_MS);
  try {
    deps.sampler.read(); // drop what was sampled before the window
    const startedAt = now();
    const cpuBefore = cpuUsage();
    await deps.sleep(forMs);
    const wallMs = now() - startedAt;
    const cpuAfter = cpuUsage();
    const { traces, sources } = deps.sampler.read();
    const cpuMs = (cpuAfter.user - cpuBefore.user + cpuAfter.system - cpuBefore.system) / 1000;
    return {
      forMs: wallMs,
      loop: { maxLagMs, lateTicks, probes },
      cpuShare: wallMs > 0 ? Math.round((cpuMs / wallMs) * 100) / 100 : null,
      sql: window.report(TOP),
      js: { ...summarizeTraces(traces, sources, deps.resolve), samplerActiveSince: deps.sampler.activeSince() },
    };
  } finally {
    clearProbe(probe);
    untap();
    release();
  }
}

function percent(share: number): string {
  return `${Math.round(share * 1000) / 10}%`;
}

/** The report for a terminal or a chat: the lag, then the three views, most expensive first. */
export function formatDaemonProfile(report: DaemonProfileReport): string {
  const lines = [
    `Daemon profile, ${Math.round(report.forMs / 1000)} s: worst loop lag ${report.loop.maxLagMs} ms (${report.loop.lateTicks} probes 500 ms or more late), CPU ${report.cpuShare ?? "?"} of one core.`,
    "",
    `Database: ${report.sql.totalMs} ms in ${report.sql.top.reduce((sum, entry) => sum + entry.calls, 0)}+ calls (top statements):`,
  ];
  for (const entry of report.sql.top.slice(0, 5)) {
    const callers = entry.callers.map((caller) => `${caller.at} ${caller.ms} ms`).join(", ");
    lines.push(
      `  ${entry.totalMs} ms, ${entry.calls} calls, max ${entry.maxMs} ms: ${entry.sql}${callers ? `\n    from ${callers}` : ""}`,
    );
  }
  lines.push("", `JavaScript: ${report.js.samples} samples. Native call on top:`);
  for (const entry of report.js.native.slice(0, 5)) lines.push(`  ${percent(entry.share)} ${entry.name}`);
  lines.push("Running JavaScript:");
  for (const entry of report.js.frames.slice(0, 8))
    lines.push(`  ${percent(entry.share)} ${entry.at}${entry.resolved ? "" : " (file not resolved)"}`);
  if (report.js.samplerActiveSince !== null)
    lines.push(
      "",
      `JavaScript sampling is on since ${new Date(report.js.samplerActiveSince).toISOString()} until the daemon restarts.`,
    );
  return lines.join("\n");
}

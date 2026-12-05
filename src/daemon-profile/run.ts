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
  /** Files the frame could be in, when its minified name is declared in more than one (`frames.ts`). */
  candidates?: string[];
  samples: number;
  share: number;
}

export interface DaemonProfileReport {
  forMs: number;
  /** Set when `--for` asked for a length outside 1..`PROFILE_MAX_SECONDS` s and was cut to `forMs`. */
  requestedSeconds?: number;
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

/** Distinct raw frames resolved per profile: only the most sampled ones are named, so resolution stays bounded. */
const RESOLVE_LIMIT = 3 * TOP;
export const TAIL_FRAMES = "(less sampled frames, not resolved)";

export function summarizeTraces(
  traces: JscTrace[],
  sources: Map<number, string>,
  resolve: NonNullable<DaemonProfileDependencies["resolve"]> = resolveFrame,
): DaemonProfileReport["js"] {
  const native = new Map<string, { name: string; samples: number }>();
  // Counted by the raw frame first; only the most sampled raw frames are resolved to a file, then merged by file
  // (correctness review of 3ba2442d, N3: resolving every distinct frame blocked the loop for seconds).
  const raw = new Map<string, { frame: JscTrace["frames"][number]; samples: number }>();
  for (const trace of traces) {
    const top = trace.frames[0];
    if (top && isNativeFrame(top) && top.name) {
      const entry = native.get(top.name) ?? { name: top.name, samples: 0 };
      entry.samples += 1;
      native.set(top.name, entry);
    }
    const js = trace.frames.find((frame) => !isNativeFrame(frame));
    if (js) {
      const key = `${js.sourceID}\u0000${js.name}\u0000${js.line}\u0000${js.column}`;
      const entry = raw.get(key) ?? { frame: js, samples: 0 };
      entry.samples += 1;
      raw.set(key, entry);
    }
  }
  const frames = new Map<string, FrameLocation & { samples: number }>();
  const ranked = [...raw.values()].sort((a, b) => b.samples - a.samples);
  let tailSamples = 0;
  for (const [position, { frame, samples }] of ranked.entries()) {
    if (position >= RESOLVE_LIMIT) {
      tailSamples += samples;
      continue;
    }
    const location = resolve(frame, sources.get(frame.sourceID));
    const entry = frames.get(location.at) ?? { ...location, samples: 0 };
    entry.samples += samples;
    frames.set(location.at, entry);
  }
  const share = (samples: number) => (traces.length > 0 ? Math.round((samples / traces.length) * 1000) / 1000 : 0);
  return {
    samples: traces.length,
    samplerActiveSince: null,
    native: rank(native, traces.length),
    // The less sampled frames are not named; their total is said last, so the shares still add up.
    frames: [
      ...rank(frames, traces.length),
      ...(tailSamples > 0
        ? [{ at: TAIL_FRAMES, resolved: false, samples: tailSamples, share: share(tailSamples) }]
        : []),
    ],
  };
}

/** Thrown when a profile starts while another one runs: both read the same destructive sample buffer. */
export class ProfileBusyError extends Error {
  readonly code = "PROFILE_BUSY";
  constructor() {
    super("Another daemon profile is running; the samples it reads would be split between the two.");
  }
}

let profileRunning = false;

export async function runDaemonProfile(forMs: number, deps: DaemonProfileDependencies): Promise<DaemonProfileReport> {
  const now = deps.now ?? Date.now;
  const cpuUsage = deps.cpuUsage ?? (() => process.cpuUsage());
  const setProbe = deps.setProbe ?? ((fn, ms) => setInterval(fn, ms));
  const clearProbe = deps.clearProbe ?? ((handle) => clearInterval(handle as ReturnType<typeof setInterval>));

  // One profile at a time: reading the sampler clears it, so two concurrent runs would each report part of the
  // samples, silently (correctness review of 3ba2442d, B2).
  if (profileRunning) throw new ProfileBusyError();
  profileRunning = true;
  try {
    return await runOneProfile(forMs, deps, now, cpuUsage, setProbe, clearProbe);
  } finally {
    profileRunning = false;
  }
}

async function runOneProfile(
  forMs: number,
  deps: DaemonProfileDependencies,
  now: () => number,
  cpuUsage: () => { user: number; system: number },
  setProbe: NonNullable<DaemonProfileDependencies["setProbe"]>,
  clearProbe: NonNullable<DaemonProfileDependencies["clearProbe"]>,
): Promise<DaemonProfileReport> {
  await deps.sampler.ensureStarted();
  const release = deps.sampler.hold();
  // The run's own window never rotates (its clock stays at the start), so a run that crosses a minute keeps it all.
  const windowStart = now();
  const window = createQueryTimeWindow(() => windowStart);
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
      // The window sits on whole minutes; the report covers this run only, so its length is the run's.
      sql: { ...window.report(TOP), windowMs: wallMs },
      js: { ...summarizeTraces(traces, sources, deps.resolve), samplerActiveSince: deps.sampler.activeSince() },
    };
  } finally {
    clearProbe(probe);
    untap();
    release();
  }
}

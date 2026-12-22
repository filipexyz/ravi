/**
 * The JavaScript sampling profiler of the daemon's main thread, on demand.
 *
 * Bun exposes JavaScriptCore's sampling profiler (`bun:jsc`): `startSamplingProfiler()` starts it and
 * `samplingProfilerStackTraces()` returns and clears the stacks gathered so far. There is no stop: once a profile has
 * run, sampling stays on until the daemon restarts (about 7% of the main thread's time, measured with Bun 1.3.3 on a
 * mixed CPU/SQLite/JSON workload). So it never starts by itself, only when someone runs `ravi daemon profile`, and
 * while it is on a timer drains and drops the stacks no profile is reading, so the buffer cannot grow.
 */

export interface JscFrame {
  sourceID: number;
  name: string;
  line: number;
  column: number;
  category: string;
}

export interface JscTrace {
  timestamp: number;
  frames: JscFrame[];
}

export interface JscSamplingApi {
  startSamplingProfiler(): void;
  samplingProfilerStackTraces(): { traces?: JscTrace[]; sources?: Array<{ sourceID: number; url?: string }> };
}

export interface SampledStacks {
  traces: JscTrace[];
  /** sourceID -> url of the loaded file (the bundle in production, the .ts file when running from source). */
  sources: Map<number, string>;
}

/** Drains the buffer every this many ms while no profile reads it. */
export const SAMPLER_IDLE_DRAIN_MS = 5_000;

export interface JsSampler {
  /** Since when sampling is on (epoch ms), or null while it never ran. */
  activeSince(): number | null;
  /** Starts sampling if needed and returns what was gathered since the last read, then keeps the buffer for the caller. */
  read(): SampledStacks;
  /** A profile is reading: the idle drain must not drop its stacks. Returns the release. */
  hold(): () => void;
}

export function createJsSampler(options: {
  load: () => Promise<JscSamplingApi> | JscSamplingApi;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => { unref?: () => void };
}): JsSampler & { ensureStarted(): Promise<void>; holders(): number } {
  const now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? ((fn, ms) => setInterval(fn, ms));
  let api: JscSamplingApi | null = null;
  let since: number | null = null;
  let holders = 0;
  let starting: Promise<void> | null = null;

  const drain = (): SampledStacks => {
    if (!api) return { traces: [], sources: new Map() };
    const raw = api.samplingProfilerStackTraces();
    const sources = new Map<number, string>();
    for (const source of raw.sources ?? []) if (source.url) sources.set(source.sourceID, source.url);
    return { traces: raw.traces ?? [], sources };
  };

  return {
    activeSince: () => since,
    ensureStarted() {
      // One start, even when two first profiles arrive together: both wait on the same promise, so one drain timer.
      starting ??= (async () => {
        const loaded = await options.load();
        loaded.startSamplingProfiler();
        api = loaded;
        since = now();
        const timer = setTimer(() => {
          if (holders === 0) drain();
        }, SAMPLER_IDLE_DRAIN_MS);
        timer.unref?.();
      })().catch((error: unknown) => {
        starting = null;
        throw error;
      });
      return starting;
    },
    holders: () => holders,
    read: drain,
    hold() {
      holders += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        holders -= 1;
      };
    },
  };
}

/** The daemon's sampler; `bun:jsc` loads only when a profile first runs. */
export const daemonJsSampler = createJsSampler({
  load: async () => (await import("bun:jsc")) as unknown as JscSamplingApi,
});

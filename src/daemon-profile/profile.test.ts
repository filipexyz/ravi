import { build } from "bun";
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQueryTimeWindow } from "../db/query-time-window.js";
import { resetFrameResolverForTests, resolveFrame } from "./frames.js";
import { ProfileBusyError, TAIL_FRAMES, clampProfileSeconds, runDaemonProfile, summarizeTraces } from "./run.js";
import { createJsSampler, type JscSamplingApi, type JscTrace } from "./sampler.js";

const NATIVE = 0xffffffff;
const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  resetFrameResolverForTests();
});

function fakeApi(batches: JscTrace[][]): JscSamplingApi & { started: number } {
  return {
    started: 0,
    startSamplingProfiler() {
      this.started += 1;
    },
    samplingProfilerStackTraces() {
      return { traces: batches.shift() ?? [], sources: [{ sourceID: 2, url: "/opt/ravi/src/threads/wait.ts" }] };
    },
  };
}

describe("js sampler", () => {
  it("starts once, and its idle drain drops stacks only while no profile holds them", async () => {
    const api = fakeApi([[{ timestamp: 1, frames: [] }], [{ timestamp: 2, frames: [] }]]);
    let idle: (() => void) | null = null;
    const sampler = createJsSampler({
      load: () => api,
      now: () => 42,
      setTimer: (fn) => {
        idle = fn;
        return {};
      },
    });
    expect(sampler.activeSince()).toBeNull();
    await sampler.ensureStarted();
    await sampler.ensureStarted();
    expect(api.started).toBe(1);
    expect(sampler.activeSince()).toBe(42);
    const release = sampler.hold();
    (idle as unknown as () => void)();
    // Held: the idle drain did not drop the first batch.
    expect(sampler.read().traces.map((trace) => trace.timestamp)).toEqual([1]);
    release();
    (idle as unknown as () => void)();
    expect(sampler.read().traces).toHaveLength(0);
  });
});

describe("summarizeTraces", () => {
  it("counts the native call on top and the innermost JavaScript frame of every sample", () => {
    const js = { sourceID: 2, name: "tick", line: 12, column: 3, category: "Baseline" };
    const open = { sourceID: NATIVE, name: "openSync", line: NATIVE, column: NATIVE, category: "Unknown Executable" };
    const traces: JscTrace[] = [
      { timestamp: 1, frames: [open, js] },
      { timestamp: 2, frames: [open, js] },
      { timestamp: 3, frames: [js] },
      {
        timestamp: 4,
        frames: [
          { ...open, name: "readFileSync" },
          { ...js, line: 40 },
        ],
      },
    ];
    const summary = summarizeTraces(traces, new Map([[2, "/opt/ravi/src/threads/wait.ts"]]));
    expect(summary.samples).toBe(4);
    expect(summary.native).toEqual([
      { name: "openSync", samples: 2, share: 0.5 },
      { name: "readFileSync", samples: 1, share: 0.25 },
    ]);
    expect(summary.frames[0]).toEqual({ at: "src/threads/wait.ts:12", resolved: true, samples: 3, share: 0.75 });
    expect(summary.frames[1]).toMatchObject({ at: "src/threads/wait.ts:40", samples: 1 });
  });
});

describe("runDaemonProfile", () => {
  it("says the statements were not measured when the router does not time them", async () => {
    const router = createQueryTimeWindow(() => 0);
    const sampler = createJsSampler({
      load: () => fakeApi([[{ timestamp: 0, frames: [] }], []]),
      setTimer: () => ({}),
    });
    const report = await runDaemonProfile(1_000, {
      sampler,
      queryTime: router,
      now: () => 0,
      setProbe: () => 1,
      clearProbe: () => {},
      sleep: async () => {},
    });
    expect(report.sql.recording).toBe(false);
  });

  it("reports lag, the window's own database time and the samples, then untaps and releases", async () => {
    let clock = 0;
    const router = createQueryTimeWindow(() => clock);
    router.setRecording(true);
    router.record("SELECT before", 900);
    let probe: (() => void) | null = null;
    let cleared = false;
    const api = fakeApi([
      [{ timestamp: 0, frames: [] }],
      [
        {
          timestamp: 1,
          frames: [{ sourceID: 2, name: "tick", line: 7, column: 1, category: "Baseline" }],
        },
      ],
    ]);
    const sampler = createJsSampler({ load: () => api, setTimer: () => ({}) });
    let untapped = 0;
    const report = await runDaemonProfile(1_000, {
      sampler,
      queryTime: {
        ...router,
        tap: (window) => {
          const untap = router.tap(window);
          return () => {
            untapped += 1;
            untap();
          };
        },
      },
      now: () => clock,
      cpuUsage: () => ({ user: clock * 500, system: 0 }),
      setProbe: (fn) => {
        probe = fn;
        return 1;
      },
      clearProbe: () => {
        cleared = true;
      },
      sleep: async () => {
        clock += 100;
        (probe as unknown as () => void)();
        clock += 700; // the loop was blocked 600 ms past the probe
        (probe as unknown as () => void)();
        router.record("SELECT during", 300);
        clock += 200;
      },
    });
    expect(report.forMs).toBe(1_000);
    expect(report.loop).toEqual({ maxLagMs: 600, lateTicks: 1, probes: 2 });
    expect(report.cpuShare).toBe(0.5);
    expect(report.sql.recording).toBe(true);
    expect(report.sql.top.map((entry) => entry.sql)).toEqual(["SELECT during"]);
    expect(report.js.frames[0]?.at).toBe("src/threads/wait.ts:7");
    expect(cleared).toBe(true);
    expect(untapped).toBe(1);
    router.record("SELECT after", 50);
    expect(router.report(5).top.map((entry) => entry.sql)).toContain("SELECT after");
  });

  it("bounds the window", () => {
    expect(clampProfileSeconds(undefined)).toBe(15);
    expect(clampProfileSeconds(0)).toBe(1);
    expect(clampProfileSeconds(999)).toBe(60);
    expect(clampProfileSeconds(Number.NaN)).toBe(15);
  });
});

describe("a real minified bundle, sampled by the real sampler", () => {
  it("names the native call and resolves the minified frame to its source file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-profile-bundle-"));
    dirs.push(dir);
    const built = await build({
      entrypoints: [join(import.meta.dir, "fixtures/hot-opener.ts")],
      outdir: dir,
      target: "bun",
      minify: true,
      sourcemap: "external",
    });
    expect(built.success).toBe(true);
    const bundle = built.outputs.find((output) => output.path.endsWith(".js"))!.path;
    const { hotOpenerForProfileTest } = (await import(bundle)) as {
      hotOpenerForProfileTest: (path: string, rounds: number) => number;
    };
    const sampler = createJsSampler({ load: async () => (await import("bun:jsc")) as unknown as JscSamplingApi });
    const report = await runDaemonProfile(400, {
      sampler,
      queryTime: createQueryTimeWindow(),
      sleep: async (ms) => {
        const until = Date.now() + ms;
        while (Date.now() < until) hotOpenerForProfileTest(bundle, 200);
      },
    });
    expect(report.js.samples).toBeGreaterThan(10);
    expect(report.js.native.map((entry) => entry.name)).toContain("openSync");
    const top = report.js.frames[0]!;
    expect(top.resolved).toBe(true);
    expect(top.at).toMatch(/^src\/daemon-profile\/fixtures\/hot-opener\.ts:\d+$/);
    expect(resolveFrame({ name: "", line: 3, column: 1 }, bundle).resolved).toBe(false);
  });
});

describe("a minified name declared in two files (correctness review of 3ba2442d, B1)", () => {
  it("is not resolved to the first file: it stays unresolved and lists both", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-profile-twins-"));
    dirs.push(dir);
    const built = await build({
      entrypoints: [join(import.meta.dir, "fixtures/twins.ts")],
      outdir: dir,
      target: "bun",
      minify: true,
      sourcemap: "external",
    });
    expect(built.success).toBe(true);
    const bundle = built.outputs.find((output) => output.path.endsWith(".js"))!.path;
    const { twinB } = (await import(bundle)) as { twinB: (path: string, rounds: number) => number };
    const sampler = createJsSampler({ load: async () => (await import("bun:jsc")) as unknown as JscSamplingApi });
    const report = await runDaemonProfile(400, {
      sampler,
      queryTime: createQueryTimeWindow(),
      sleep: async (ms) => {
        const until = Date.now() + ms;
        while (Date.now() < until) twinB(bundle, 200);
      },
    });
    const top = report.js.frames[0]!;
    // Only twin-b.ts ran; a resolver that trusts the first declaration names twin-a.ts with full confidence.
    expect(top.at).not.toContain("twin-a.ts");
    expect(top.resolved).toBe(false);
    expect(top.candidates).toEqual(["src/daemon-profile/fixtures/twin-a.ts", "src/daemon-profile/fixtures/twin-b.ts"]);
  });
});

describe("one profile at a time (correctness review of 3ba2442d, B2)", () => {
  it("refuses a second run while one reads the sampler, and runs again after it", async () => {
    let finish: (() => void) | null = null;
    const sampler = createJsSampler({ load: () => fakeApi([]), setTimer: () => ({}) });
    const deps = {
      sampler,
      queryTime: createQueryTimeWindow(),
      setProbe: () => 1,
      clearProbe: () => {},
    };
    const first = runDaemonProfile(1_000, { ...deps, sleep: () => new Promise<void>((done) => (finish = done)) });
    await Promise.resolve();
    await expect(runDaemonProfile(1_000, { ...deps, sleep: async () => {} })).rejects.toBeInstanceOf(ProfileBusyError);
    for (let i = 0; i < 10 && !finish; i += 1) await Promise.resolve();
    (finish as unknown as () => void)();
    await first;
    await expect(runDaemonProfile(1_000, { ...deps, sleep: async () => {} })).resolves.toBeDefined();
  });

  it("starts the sampler once when two first profiles arrive together", async () => {
    let loads = 0;
    let timers = 0;
    let unblock: (() => void) | null = null;
    const gate = new Promise<void>((done) => (unblock = done));
    const sampler = createJsSampler({
      load: async () => {
        loads += 1;
        await gate;
        return fakeApi([]);
      },
      setTimer: () => {
        timers += 1;
        return {};
      },
    });
    const both = Promise.all([sampler.ensureStarted(), sampler.ensureStarted()]);
    (unblock as unknown as () => void)();
    await both;
    expect([loads, timers]).toEqual([1, 1]);
  });

  it("releases its hold on the sampler, also when the run fails", async () => {
    const sampler = createJsSampler({ load: () => fakeApi([]), setTimer: () => ({}) });
    const deps = { sampler, queryTime: createQueryTimeWindow(), setProbe: () => 1, clearProbe: () => {} };
    await runDaemonProfile(1_000, { ...deps, sleep: async () => {} });
    expect(sampler.holders()).toBe(0);
    await expect(
      runDaemonProfile(1_000, {
        ...deps,
        sleep: async () => {
          expect(sampler.holders()).toBe(1);
          throw new Error("boom");
        },
      }),
    ).rejects.toThrow("boom");
    expect(sampler.holders()).toBe(0);
  });
});

describe("the run's database window (correctness review of 3ba2442d, N2)", () => {
  it("is the run's own length and keeps statements across a minute boundary", async () => {
    let clock = 59_500; // half a second before a whole minute
    const router = createQueryTimeWindow(() => clock);
    router.setRecording(true);
    const sampler = createJsSampler({ load: () => fakeApi([]), setTimer: () => ({}) });
    const report = await runDaemonProfile(1_000, {
      sampler,
      queryTime: router,
      now: () => clock,
      setProbe: () => 1,
      clearProbe: () => {},
      sleep: async () => {
        router.record("SELECT before minute", 10);
        clock += 1_000;
        router.record("SELECT after minute", 10);
      },
    });
    expect(report.sql.windowMs).toBe(1_000);
    expect(report.sql.top.map((entry) => entry.sql).sort()).toEqual(["SELECT after minute", "SELECT before minute"]);
  });
});

describe("the daemon marks its own process (correctness review of 3ba2442d, B3)", () => {
  it("calls markDaemonProcess in startDaemon, before the gateway can take a command", () => {
    const source = readFileSync(new URL("../daemon.ts", import.meta.url), "utf8");
    const body = source.slice(source.indexOf("export async function startDaemon("));
    const mark = body.search(/^\s+markDaemonProcess\(\);$/m);
    expect(mark).toBeGreaterThan(0);
    const gateway = body.search(/startSdkGateway|startHttpServer|Bun\.serve/);
    if (gateway > 0) expect(mark).toBeLessThan(gateway);
    expect(source.match(/^\s+markDaemonProcess\(\);$/gm)?.length).toBe(1);
  });
});

describe("resolution cost (correctness review of 3ba2442d, N3)", () => {
  it("resolves only the most sampled raw frames, whatever the number of distinct ones", () => {
    const traces: JscTrace[] = [];
    for (let i = 0; i < 500; i += 1)
      for (let n = 0; n < (i === 7 ? 50 : 1); n += 1)
        traces.push({
          timestamp: i,
          frames: [{ sourceID: 2, name: `f${i}`, line: i + 1, column: 1, category: "JIT" }],
        });
    let resolved = 0;
    const js = summarizeTraces(traces, new Map([[2, "/opt/ravi/dist/bundle/index.js"]]), (frame) => {
      resolved += 1;
      return { at: `src/x.ts:${frame.line}`, resolved: true };
    });
    expect(resolved).toBeLessThanOrEqual(30);
    expect(js.frames[0]).toMatchObject({ at: "src/x.ts:8", samples: 50 });
    expect(js.frames.at(-1)).toMatchObject({ at: TAIL_FRAMES, resolved: false, samples: 470 });
  });
});

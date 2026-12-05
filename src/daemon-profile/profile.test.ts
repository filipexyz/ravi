import { build } from "bun";
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQueryTimeWindow } from "../db/query-time-window.js";
import { QUERY_PACKAGE_ROOT } from "../db/query-time-window.js";
import { packageSourcePath, resolveFrames, scanSourceMapPositions } from "./frames.js";
import {
  LATE_TICK_MS,
  OTHER_FRAMES,
  ProfileBusyError,
  clampProfileSeconds,
  runDaemonProfile,
  summarizeTraces,
} from "./run.js";
import { createJsSampler, type JscSamplingApi, type JscTrace } from "./sampler.js";

const NATIVE = 0xffffffff;
const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function fakeApi(batches: JscTrace[][]): JscSamplingApi & { started: number } {
  return {
    started: 0,
    startSamplingProfiler() {
      this.started += 1;
    },
    samplingProfilerStackTraces() {
      return {
        traces: batches.shift() ?? [],
        sources: [{ sourceID: 2, url: `${QUERY_PACKAGE_ROOT}/src/threads/wait.ts` }],
      };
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
  it("counts the native call on top and the innermost JavaScript frame of every sample", async () => {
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
    const summary = await summarizeTraces(traces, new Map([[2, `${QUERY_PACKAGE_ROOT}/src/threads/wait.ts`]]));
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
    expect((await resolveFrames([{ name: "", line: 0, column: 1 }], bundle))[0]?.resolved).toBe(false);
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
  it("resolves only the most sampled raw frames, whatever the number of distinct ones", async () => {
    const traces: JscTrace[] = [];
    for (let i = 0; i < 500; i += 1)
      for (let n = 0; n < (i === 7 ? 50 : 1); n += 1)
        traces.push({
          timestamp: i,
          frames: [{ sourceID: 2, name: `f${i}`, line: i + 1, column: 1, category: "JIT" }],
        });
    let resolved = 0;
    const js = await summarizeTraces(traces, new Map([[2, "/opt/ravi/dist/bundle/index.js"]]), async (frames) => {
      resolved += frames.length;
      return frames.map((frame) => ({ at: `src/x.ts:${frame.line}`, resolved: true }));
    });
    expect(resolved).toBeLessThanOrEqual(30);
    expect(js.frames[0]).toMatchObject({ at: "src/x.ts:8", samples: 50 });
    expect(js.frames.at(-1)).toMatchObject({ at: OTHER_FRAMES, resolved: false, samples: 549 - 50 - 9 });
  });
});

/** Builds `entry` minified with an external source map, the way production ships, and returns the bundle path. */
async function bundleOf(entry: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "ravi-profile-bundle-"));
  dirs.push(dir);
  const built = await build({
    entrypoints: [join(import.meta.dir, entry)],
    outdir: dir,
    target: "bun",
    minify: true,
    sourcemap: "external",
  });
  expect(built.success).toBe(true);
  return built.outputs.find((output) => output.path.endsWith(".js"))!.path;
}

function jsShare(frames: Array<{ at: string; samples: number }>, prefix: string): number {
  const total = frames.reduce((sum, entry) => sum + entry.samples, 0);
  const there = frames.filter((entry) => entry.at.startsWith(prefix)).reduce((sum, entry) => sum + entry.samples, 0);
  return total > 0 ? there / total : 0;
}

describe("a known hot method, a same-named function elsewhere (Codex review of 4de2b2dc, B1)", () => {
  it("puts more than 90% of the JavaScript samples in the file that ran, none in the one that did not", async () => {
    const bundle = await bundleOf("fixtures/methods.ts");
    const { work } = (await import(bundle)) as { work: (path: string, rounds: number) => number };
    const sampler = createJsSampler({ load: async () => (await import("bun:jsc")) as unknown as JscSamplingApi });
    const report = await runDaemonProfile(500, {
      sampler,
      queryTime: createQueryTimeWindow(),
      sleep: async (ms) => {
        const until = Date.now() + ms;
        while (Date.now() < until) work(bundle, 200);
      },
    });
    expect(report.js.frames.length).toBeGreaterThan(0);
    expect(jsShare(report.js.frames, "src/daemon-profile/fixtures/method-worker.ts:")).toBeGreaterThan(0.9);
    expect(report.js.frames.some((entry) => entry.at.includes("method-sibling"))).toBe(false);
    expect(JSON.stringify(report.js.frames)).not.toContain(QUERY_PACKAGE_ROOT);
  });

  it("the hot-opener fixture: more than 90% of the JavaScript samples in its file", async () => {
    const bundle = await bundleOf("fixtures/hot-opener.ts");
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
    expect(jsShare(report.js.frames, "src/daemon-profile/fixtures/hot-opener.ts:")).toBeGreaterThan(0.9);
  });
});

describe("which files count as this package's (Sonnet N1 and Codex N2 of 4de2b2dc)", () => {
  it("never names a dependency's src/ or a host path", async () => {
    const root = "/opt/ravi";
    expect(packageSourcePath("/opt/ravi/src/threads/wait.ts", root)).toBe("src/threads/wait.ts");
    expect(packageSourcePath("/opt/ravi/node_modules/pkg/src/index.ts", root)).toBeNull();
    expect(packageSourcePath("/opt/ravi/src/node_modules/pkg/x.ts", root)).toBeNull();
    expect(packageSourcePath("/private/tmp/x/src/gateway.ts", root)).toBeNull();
    const outside = await resolveFrames([{ name: "f", line: 30, column: 2 }], "/private/tmp/x/gateway.ts", { root });
    expect(outside[0]).toEqual({ at: "(outside the package) gateway.ts:30", resolved: false });
    const dependency = await resolveFrames([{ name: "f", line: 4, column: 3 }], "/opt/ravi/dist/bundle/index.js", {
      root,
      mapExists: async () => true,
      scan: async () => ({ sources: ["../../node_modules/somepkg/src/index.ts"], matches: [[0]] }),
    });
    expect(dependency[0]?.resolved).toBe(false);
    expect(dependency[0]?.at).not.toContain("/opt/ravi");
    expect(dependency[0]?.candidates).toEqual(["(outside the package) index.ts"]);
  });

  it("resolves a bundle frame only when its position is in exactly one file of the package", async () => {
    const options = (matches: number[]) => ({
      root: "/opt/ravi",
      mapExists: async () => true,
      scan: async () => ({ sources: ["../../src/a.ts", "../../src/b.ts"], matches: [matches] }),
    });
    const url = "/opt/ravi/dist/bundle/index.js";
    const frame = { name: "r", line: 6, column: 17 };
    expect((await resolveFrames([frame], url, options([1])))[0]).toEqual({ at: "src/b.ts:6", resolved: true });
    const both = (await resolveFrames([frame], url, options([0, 1])))[0];
    expect(both).toMatchObject({ resolved: false, candidates: ["src/a.ts", "src/b.ts"] });
    expect((await resolveFrames([frame], url, options([])))[0]?.resolved).toBe(false);
    const many = {
      root: "/opt/ravi",
      mapExists: async () => true,
      scan: async () => ({
        sources: Array.from({ length: 8 }, (_, i) => `../../src/f${i}.ts`),
        matches: [[0, 1, 2, 3, 4, 5, 6, 7]],
      }),
    };
    expect((await resolveFrames([frame], url, many))[0]).toMatchObject({ resolved: false, candidateCount: 8 });
  });

  it("scans a VLQ source map for exact original positions", () => {
    // Two segments: [0,0,0,0] -> file 0 line 0 col 0; next line [4,+1,+5,+16] -> file 1 line 5 col 16.
    const mappings = "AAAA;ICKgB";
    expect(
      scanSourceMapPositions(mappings, [
        [0, 0],
        [5, 16],
        [5, 15],
      ]),
    ).toEqual([[0], [1], []]);
  });
});

describe("a known stall at the end of the window (Codex review of 4de2b2dc, B2)", () => {
  const run = (order: "end-first" | "probe-first") => {
    let clock = 0;
    let probe: (() => void) | null = null;
    const sampler = createJsSampler({ load: () => fakeApi([]), setTimer: () => ({}) });
    return runDaemonProfile(1_000, {
      sampler,
      queryTime: createQueryTimeWindow(),
      now: () => clock,
      setProbe: (fn) => {
        probe = fn;
        return 1;
      },
      clearProbe: () => {},
      sleep: async () => {
        for (let i = 0; i < 9; i += 1) {
          clock += 100;
          (probe as unknown as () => void)();
        }
        clock += 65;
        clock += 730; // the stall, across the end of the window
        if (order === "probe-first") (probe as unknown as () => void)();
      },
    });
  };

  it("is measured whether the end of the window or the overdue probe runs first, and counted once", async () => {
    for (const order of ["end-first", "probe-first"] as const) {
      const report = await run(order);
      expect(report.loop.maxLagMs).toBeGreaterThanOrEqual(0.9 * 730);
      expect(report.loop.lateTicks).toBe(1);
    }
  });

  it("is measured with real timers: a 730 ms block near the end reads as at least 657 ms", async () => {
    const sampler = createJsSampler({ load: () => fakeApi([]), setTimer: () => ({}) });
    const report = await runDaemonProfile(1_000, {
      sampler,
      queryTime: createQueryTimeWindow(),
      sleep: async (ms) => {
        await new Promise((done) => setTimeout(done, ms - 35));
        const until = Date.now() + 730;
        while (Date.now() < until) {
          // the main thread is busy: no timer can fire
        }
      },
    });
    expect(report.loop.maxLagMs).toBeGreaterThanOrEqual(657);
    expect(report.loop.lateTicks).toBeGreaterThanOrEqual(1);
  }, 10_000);

  it("counts a probe exactly LATE_TICK_MS late, not one a millisecond less", async () => {
    for (const [late, ticks] of [
      [LATE_TICK_MS - 1, 0],
      [LATE_TICK_MS, 1],
    ] as const) {
      let clock = 0;
      let probe: (() => void) | null = null;
      const sampler = createJsSampler({ load: () => fakeApi([]), setTimer: () => ({}) });
      const report = await runDaemonProfile(1_000, {
        sampler,
        queryTime: createQueryTimeWindow(),
        now: () => clock,
        setProbe: (fn) => {
          probe = fn;
          return 1;
        },
        clearProbe: () => {},
        sleep: async () => {
          clock += 100 + late;
          (probe as unknown as () => void)();
        },
      });
      expect(report.loop.lateTicks).toBe(ticks);
    }
  });
});

describe("every JavaScript sample is accounted for (Codex review of 4de2b2dc, B3)", () => {
  for (const distinct of [15, 30, 45]) {
    it(`with ${distinct} distinct locations, the frame entries add up to the JavaScript samples`, async () => {
      const traces: JscTrace[] = [];
      for (let i = 0; i < distinct; i += 1)
        for (let n = 0; n <= i % 4; n += 1)
          traces.push({
            timestamp: i,
            frames: [{ sourceID: 2, name: `f${i}`, line: i + 1, column: 1, category: "JIT" }],
          });
      traces.push({
        timestamp: 999,
        frames: [{ sourceID: NATIVE, name: "openSync", line: NATIVE, column: NATIVE, category: "x" }],
      });
      const js = await summarizeTraces(traces, new Map([[2, "/x/index.js"]]), async (frames) =>
        frames.map((frame) => ({ at: `src/f${frame.line}.ts:${frame.line}`, resolved: true })),
      );
      expect(js.frames.reduce((sum, entry) => sum + entry.samples, 0)).toBe(traces.length - 1);
    });
  }
});

describe("the rest of the measurements (Sonnet N2 of 4de2b2dc)", () => {
  it("cpuShare counts user and system time", async () => {
    let clock = 0;
    let cpu = { user: 0, system: 0 };
    const sampler = createJsSampler({ load: () => fakeApi([]), setTimer: () => ({}) });
    const report = await runDaemonProfile(1_000, {
      sampler,
      queryTime: createQueryTimeWindow(),
      now: () => clock,
      cpuUsage: () => cpu,
      setProbe: () => 1,
      clearProbe: () => {},
      sleep: async () => {
        clock += 1_000;
        cpu = { user: 300_000, system: 200_000 };
      },
    });
    expect(report.cpuShare).toBe(0.5);
  });

  it("the idle drain timer does not keep the process alive, and a failed start can be retried", async () => {
    let unrefs = 0;
    let attempts = 0;
    const sampler = createJsSampler({
      load: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("bun:jsc unavailable");
        return fakeApi([]);
      },
      setTimer: () => ({
        unref: () => {
          unrefs += 1;
        },
      }),
    });
    await expect(sampler.ensureStarted()).rejects.toThrow("bun:jsc unavailable");
    await sampler.ensureStarted();
    expect([attempts, unrefs]).toEqual([2, 1]);
  });

  it("a frame is native by any one of its markers", async () => {
    const js = { sourceID: 2, name: "tick", line: 12, column: 3, category: "JIT" };
    for (const marker of [{ sourceID: NATIVE }, { sourceID: -1 }, { line: NATIVE }]) {
      const summary = await summarizeTraces(
        [{ timestamp: 1, frames: [{ ...js, ...marker, name: "nativeCall" }, js] }],
        new Map([[2, `${QUERY_PACKAGE_ROOT}/src/threads/wait.ts`]]),
      );
      expect(summary.native.map((entry) => entry.name)).toEqual(["nativeCall"]);
      expect(summary.frames[0]?.at).toBe("src/threads/wait.ts:12");
    }
  });
});

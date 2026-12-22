import { build } from "bun";
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQueryTimeWindow } from "../db/query-time-window.js";
import { QUERY_PACKAGE_ROOT } from "../db/query-time-window.js";
import { loadedFileLabel, rawFrameLocation } from "./frames.js";
import {
  FRAMES_NOTE,
  LATE_TICK_MS,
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
    const summary = summarizeTraces(traces, new Map([[2, `${QUERY_PACKAGE_ROOT}/src/threads/wait.ts`]]));
    expect(summary.samples).toBe(4);
    expect(summary.native).toEqual([
      { name: "openSync", samples: 2, share: 0.5 },
      { name: "readFileSync", samples: 1, share: 0.25 },
    ]);
    expect(summary.frames[0]).toEqual({
      at: "tick @ src/threads/wait.ts:12:3",
      resolved: false,
      samples: 3,
      share: 0.75,
    });
    expect(summary.frames[1]).toMatchObject({ at: "tick @ src/threads/wait.ts:40:3", samples: 1 });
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
    expect(report.js.frames[0]?.at).toBe("tick @ src/threads/wait.ts:7:1");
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

async function profileWhile(work: () => void, ms = 450) {
  // The real sampler, with its last batch counted here: how many samples had a JavaScript frame, as the
  // sampler returned them (the run reads twice; the second read is the window).
  let lastJsSamples = 0;
  const sampler = createJsSampler({
    load: async () => {
      const jsc = (await import("bun:jsc")) as unknown as JscSamplingApi;
      return {
        startSamplingProfiler: () => jsc.startSamplingProfiler(),
        samplingProfilerStackTraces: () => {
          const raw = jsc.samplingProfilerStackTraces();
          lastJsSamples = (raw.traces ?? []).filter((trace) =>
            trace.frames.some((f) => !(f.sourceID === NATIVE || f.sourceID < 0 || f.line === NATIVE)),
          ).length;
          return raw;
        },
      };
    },
  });
  const report = await runDaemonProfile(ms, {
    sampler,
    queryTime: createQueryTimeWindow(),
    sleep: async (forMs) => {
      const until = Date.now() + forMs;
      while (Date.now() < until) work();
    },
  });
  return { ...report, observedJsSamples: lastJsSamples };
}

/** No frame is attributed to a source file, every frame is marked unresolved, and the frame samples add up. */
function expectRawFrames(report: Awaited<ReturnType<typeof profileWhile>>) {
  expect(report.js.note).toBe(FRAMES_NOTE);
  for (const entry of report.js.frames) {
    expect(entry.resolved).toBe(false);
    // Only the file the sampler says was loaded: a bundle's frames never name a source file of the bundle.
    expect(entry.at).not.toMatch(/fixtures\/|hot-opener\.ts|method-(worker|sibling)\.ts|external\.ts/);
  }
  // Every sample with a JavaScript frame is in exactly one entry (the ten shown and `(other frames)`).
  expect(report.observedJsSamples).toBeGreaterThan(0);
  expect(report.js.frames.reduce((sum, entry) => sum + entry.samples, 0)).toBe(report.observedJsSamples);
  expect(JSON.stringify(report.js.frames)).not.toContain(tmpdir());
}

describe("frames are reported raw, never attributed to a source file (Codex review of 5e94db25, B1: scope cut)", () => {
  it("a Bun bundle: the native call is named, frames stay on the loaded file", async () => {
    const bundle = await bundleOf("fixtures/hot-opener.ts");
    const { hotOpenerForProfileTest } = (await import(bundle)) as {
      hotOpenerForProfileTest: (path: string, rounds: number) => number;
    };
    const report = await profileWhile(() => hotOpenerForProfileTest(bundle, 200));
    expect(report.js.samples).toBeGreaterThan(10);
    expect(report.js.native.map((entry) => entry.name)).toContain("openSync");
    expectRawFrames(report);
    expect(report.js.frames[0]?.at).toContain("@ (outside the package) hot-opener.js:");
  });

  it("a hot method with a same-named function in another file: neither source file is named", async () => {
    const bundle = await bundleOf("fixtures/methods.ts");
    const { work } = (await import(bundle)) as { work: (path: string, rounds: number) => number };
    const report = await profileWhile(() => work(bundle, 200));
    expectRawFrames(report);
    expect(JSON.stringify(report.js.frames)).not.toMatch(/method-(worker|sibling)\.ts/);
  });

  it("the Codex scenario: a TypeScript outFile with an external map whose generated positions exist in a package file", async () => {
    const ts = (await import("typescript")).default;
    const dir = mkdtempSync(join(tmpdir(), "ravi-profile-tsc-"));
    dirs.push(dir);
    const external = join(dir, "external.ts");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(
      external,
      'namespace Ext {\n  export function hot(path: string, rounds: number) {\n    const fs = require("node:fs");\n    for (let i = 0; i < rounds; i += 1) {\n      fs.closeSync(fs.openSync(path, "r"));\n    }\n  }\n  (globalThis as any).__ravi_profile_hot = hot;\n}\n',
    );
    const program = ts.createProgram([external], {
      module: ts.ModuleKind.None,
      target: ts.ScriptTarget.ESNext,
      sourceMap: true,
      outFile: join(dir, "out.js"),
      types: [],
    });
    program.emit();
    const out = join(dir, "out.js");
    const { readFileSync: read } = await import("node:fs");
    expect(read(`${out}.map`, "utf8")).toContain("external.ts");
    require(out); // loaded from its file, so the sampler reports out.js and the map sits next to it
    const hot = (globalThis as unknown as { __ravi_profile_hot: (path: string, rounds: number) => void })
      .__ravi_profile_hot;
    const report = await profileWhile(() => hot("/dev/null", 200));
    expectRawFrames(report);
    expect(report.js.frames.some((entry) => entry.at.includes("@ (outside the package) out.js:"))).toBe(true);
  });

  it("labels the loaded file relative to the package, never a dependency's tree or a host path", () => {
    const root = "/opt/ravi";
    expect(loadedFileLabel("/opt/ravi/dist/bundle/index.js", root)).toBe("dist/bundle/index.js");
    expect(loadedFileLabel("/opt/ravi/src/threads/wait.ts", root)).toBe("src/threads/wait.ts");
    expect(loadedFileLabel("/opt/ravi/node_modules/pkg/src/index.ts", root)).toBe("(outside the package) index.ts");
    expect(loadedFileLabel("/private/tmp/x/gateway.ts", root)).toBe("(outside the package) gateway.ts");
    expect(loadedFileLabel(undefined, root)).toBe("(unknown file)");
    expect(rawFrameLocation({ name: "r", line: 6, column: 17 }, "/opt/ravi/dist/bundle/index.js", root)).toEqual({
      at: "r @ dist/bundle/index.js:6:17",
      resolved: false,
    });
    expect(rawFrameLocation({ name: "", line: NATIVE, column: NATIVE }, undefined, root).at).toBe(
      "(anonymous) @ (unknown file)",
    );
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
    it(`with ${distinct} distinct locations, the frame entries add up to the JavaScript samples`, () => {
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
      const js = summarizeTraces(traces, new Map([[2, "/x/index.js"]]));
      expect(js.frames.length).toBe(Math.min(distinct, 10) + (distinct > 10 ? 1 : 0));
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
      const summary = summarizeTraces(
        [{ timestamp: 1, frames: [{ ...js, ...marker, name: "nativeCall" }, js] }],
        new Map([[2, `${QUERY_PACKAGE_ROOT}/src/threads/wait.ts`]]),
      );
      expect(summary.native.map((entry) => entry.name)).toEqual(["nativeCall"]);
      expect(summary.frames[0]?.at).toBe("tick @ src/threads/wait.ts:12:3");
    }
  });
});

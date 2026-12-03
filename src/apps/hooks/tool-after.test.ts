import { afterAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RaviAppManifest, RaviAppManifestRecord } from "../types.js";
import { toolAfterHookOf, toolAfterMatches, validateAppHooks } from "./manifest.js";
import { runAppToolAfterHook } from "./runner.js";
import {
  type AppToolAfterCall,
  type AppToolAfterTraceEvent,
  appHookTurnKindFromProvenance,
  boundedToolInput,
  boundedToolOutput,
  buildAppToolAfterRequest,
  fireAppToolAfterHooks,
  runAppToolAfterHooks,
} from "./tool-after.js";
import { APP_TOOL_AFTER_MAX_INPUT_BYTES, APP_TOOL_AFTER_MAX_OUTPUT_BYTES } from "./types.js";

const sleep = (ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms));

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

interface FixtureOptions {
  id?: string;
  match?: { tools: string[] };
  timeoutMs?: number;
}

/** A real app on disk whose toolAfter hook is `script`, run by this Bun. */
function appWith(script: string, options: FixtureOptions = {}): { app: RaviAppManifestRecord; dir: string } {
  const id = options.id ?? "afterdemo";
  const dir = mkdtempSync(join(tmpdir(), "ravi-app-tool-after-"));
  dirs.push(dir);
  writeFileSync(join(dir, "hook.ts"), script);
  const manifest = {
    schema: "ravi.app/v1",
    id,
    name: "After demo",
    version: "1.0.0",
    description: "test",
    interfaces: { cli: {} },
    context: { allow: [] },
    permissions: {},
    operations: { [`${id}.after`]: { interface: "cli", command: `${process.execPath} ./hook.ts` } },
    hooks: {
      toolAfter: {
        operation: `${id}.after`,
        ...(options.match ? { match: options.match } : {}),
        ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      },
    },
  };
  const path = join(dir, "ravi.app.json");
  writeFileSync(path, JSON.stringify(manifest));
  return {
    dir,
    app: {
      id,
      name: "After demo",
      version: "1.0.0",
      description: "test",
      schema: "ravi.app/v1",
      source: "state",
      path,
      relativePath: `${id}/ravi.app.json`,
      rootPath: dir,
      interfaceNames: ["cli"],
      permissions: { required: [], optional: [], mutating: [], provider: null },
      valid: true,
      errors: [],
      warnings: [],
      manifest: manifest as unknown as RaviAppManifestRecord["manifest"],
    },
  };
}

const call = (overrides: Partial<AppToolAfterCall> = {}): AppToolAfterCall => ({
  sessionKey: "agent:agent-x:main",
  sessionName: "main",
  agentId: "agent-x",
  toolId: "toolu_1",
  toolName: "Bash",
  toolInput: { command: "ls -la" },
  content: "total 0\n",
  isError: false,
  durationMs: 12,
  source: undefined,
  provenance: undefined,
  at: Date.parse("2026-12-03T03:00:00.000Z"),
  ...overrides,
});

const binding = (appId: string) => ({
  appId,
  agentId: "agent-x",
  hook: "toolAfter" as const,
  enabledAt: 1,
  enabledBy: "operator",
});

function manifestOf(hooks: unknown, operations?: Record<string, unknown>): RaviAppManifest {
  return {
    schema: "ravi.app/v1",
    id: "m",
    name: "m",
    version: "1.0.0",
    description: "t",
    interfaces: { cli: {} },
    context: { allow: [] },
    permissions: {},
    operations: operations ?? { "m.after": { interface: "cli", command: "bun ./hook.ts" } },
    hooks,
  } as unknown as RaviAppManifest;
}

describe("hooks.toolAfter in the manifest", () => {
  it("accepts operation, timeoutMs up to 10000 and match.tools", () => {
    const errors = validateAppHooks(
      manifestOf({
        toolAfter: { operation: "m.after", timeoutMs: 10_000, match: { tools: ["Bash", "mcp__ravi__*"] } },
      }),
    );
    expect(errors).toEqual([]);
  });

  it("refuses an order (it answers nothing), a timeout above 10000 and unknown keys", () => {
    const errors = validateAppHooks(
      manifestOf({ toolAfter: { operation: "m.after", order: 5, timeoutMs: 10_001, cache: {} } }),
    );
    expect(errors).toContain("Unknown key hooks.toolAfter.order.");
    expect(errors).toContain("Unknown key hooks.toolAfter.cache.");
    expect(errors).toContain("hooks.toolAfter.timeoutMs must be at most 10000.");
  });

  it("refuses a bad match: empty list, a star in the middle, a non-string, too long", () => {
    expect(
      validateAppHooks(manifestOf({ toolAfter: { operation: "m.after", match: { tools: [] } } })).join(" "),
    ).toContain("non-empty array");
    expect(
      validateAppHooks(manifestOf({ toolAfter: { operation: "m.after", match: { tools: ["Ba*sh"] } } })).join(" "),
    ).toContain("only as the last character");
    expect(
      validateAppHooks(manifestOf({ toolAfter: { operation: "m.after", match: { tools: [3] } } })).join(" "),
    ).toContain("tool name");
    expect(
      validateAppHooks(manifestOf({ toolAfter: { operation: "m.after", match: { tools: ["x".repeat(129)] } } })).join(
        " ",
      ),
    ).toContain("1 to 128");
    expect(
      validateAppHooks(manifestOf({ toolAfter: { operation: "m.after", match: { nope: 1 } } })).join(" "),
    ).toContain("Unknown key hooks.toolAfter.match.nope.");
  });

  it("refuses a mutating or non-cli hook operation, like the prompt hook", () => {
    expect(
      validateAppHooks(
        manifestOf(
          { toolAfter: { operation: "m.after" } },
          { "m.after": { interface: "cli", command: "bun ./h.ts", mutating: true } },
        ),
      ).join(" "),
    ).toContain("must not be mutating");
  });

  it("still refuses toolBefore until it ships", () => {
    expect(validateAppHooks(manifestOf({ toolBefore: { operation: "m.after" } })).join(" ")).toContain(
      "hooks.toolBefore is not supported yet",
    );
  });

  it("matches the exact name, the canonical name and a prefix; no match list means every tool", () => {
    const record = appWith("", { match: { tools: ["Bash", "mcp__ravi__*"] } }).app;
    const hook = toolAfterHookOf(record);
    expect(hook?.tools).toEqual(["Bash", "mcp__ravi__*"]);
    expect(toolAfterMatches(hook!, ["exec_command", "Bash"])).toBe(true);
    expect(toolAfterMatches(hook!, ["mcp__ravi__sessions_list"])).toBe(true);
    expect(toolAfterMatches(hook!, ["Read"])).toBe(false);
    expect(toolAfterMatches({ operation: "x", timeoutMs: 1, tools: [] }, ["Read"])).toBe(true);
  });
});

describe("what the hook is told about the call", () => {
  it("keeps a short output whole and cuts a long one on a character boundary, saying so", () => {
    expect(boundedToolOutput("ok")).toEqual({ text: "ok", truncated: false, bytes: 2 });
    const long = "é".repeat(APP_TOOL_AFTER_MAX_OUTPUT_BYTES); // 2 bytes each
    const bounded = boundedToolOutput(long);
    expect(bounded.truncated).toBe(true);
    expect(bounded.bytes).toBe(APP_TOOL_AFTER_MAX_OUTPUT_BYTES * 2);
    expect(Buffer.byteLength(bounded.text, "utf8")).toBeLessThanOrEqual(APP_TOOL_AFTER_MAX_OUTPUT_BYTES);
    expect(bounded.text.includes("�")).toBe(false);
  });

  it("writes a structured content as JSON and an absent one as an empty text", () => {
    expect(boundedToolOutput({ a: 1 }).text).toBe('{"a":1}');
    expect(boundedToolOutput(undefined)).toEqual({ text: "", truncated: false, bytes: 0 });
  });

  it("replaces an input past the limit by a marker with its size", () => {
    expect(boundedToolInput({ command: "ls" })).toEqual({ command: "ls" });
    const big = { data: "x".repeat(APP_TOOL_AFTER_MAX_INPUT_BYTES) };
    const marker = boundedToolInput(big) as { truncated: boolean; bytes: number };
    expect(marker.truncated).toBe(true);
    expect(marker.bytes).toBeGreaterThan(APP_TOOL_AFTER_MAX_INPUT_BYTES);
    expect(boundedToolInput(undefined)).toBeNull();
  });

  it("builds the request with the canonical name, the call and no operator flag", () => {
    const { app } = appWith("");
    const request = buildAppToolAfterRequest(
      call({
        toolName: "exec_command",
        isError: true,
        durationMs: undefined,
        source: { channel: "whatsapp", accountId: "a", chatId: "c1", contactId: "ct_1", actorType: "contact" },
      }),
      app,
      "Bash",
    );
    expect(request.schema).toBe("ravi.app.hook.tool-after.request/v1");
    expect(request.tool).toMatchObject({
      callId: "toolu_1",
      name: "exec_command",
      canonical: "Bash",
      isError: true,
      durationMs: null,
      interceptedBy: [],
    });
    expect(request.actor).toEqual({ type: "contact", contactId: "ct_1", agentId: null });
    expect(request.chat).toMatchObject({ id: "c1", channel: "whatsapp" });
    expect("operator" in request.actor).toBe(false);
    expect(request.turn.at).toBe("2026-12-03T03:00:00.000Z");
  });

  it("derives the turn kind from the provenance the event loop already classified", () => {
    expect(appHookTurnKindFromProvenance(undefined)).toBe("cli");
    const of = (origin: string) => appHookTurnKindFromProvenance({ origin } as never);
    expect(of("human")).toBe("chat");
    expect(of("cron")).toBe("cron");
    expect(of("session-followup")).toBe("followup");
    expect(of("agent")).toBe("relay");
    // No origin signal: the chat decides.
    expect(of("unknown")).toBe("cli");
    expect(
      appHookTurnKindFromProvenance({ origin: "unknown" } as never, { channel: "c", accountId: "a", chatId: "x" }),
    ).toBe("chat");
  });
});

describe("the toolAfter runner", () => {
  const hook = (timeoutMs = 3_000) => ({ operation: "afterdemo.after", timeoutMs, tools: [] as string[] });

  it("hands the call over on stdin and takes exit 0 as done, whatever it prints", async () => {
    const { app, dir } = appWith(`
      import { writeFileSync } from "node:fs";
      const input = JSON.parse(await Bun.stdin.text());
      writeFileSync("seen.json", JSON.stringify({ tool: input.tool, key: process.env.RAVI_CONTEXT_KEY ?? null, session: process.env.RAVI_SESSION_KEY ?? null }));
      process.stdout.write("x".repeat(500_000)); // far past any answer limit: it is thrown away, not a failure
      await Bun.sleep(400); // stay alive after writing: a runner that counted this stdout would kill the child here
    `);
    const request = buildAppToolAfterRequest(call(), app, "Bash");
    const outcome = await runAppToolAfterHook(app, hook(), request, {
      env: { ...process.env, RAVI_CONTEXT_KEY: "secret-key", RAVI_SESSION_KEY: "agent:x:main" },
    });
    expect(outcome.ok).toBe(true);
    const seen = JSON.parse(readFileSync(join(dir, "seen.json"), "utf8"));
    expect(seen.tool.output.text).toBe("total 0\n");
    expect(seen.tool.canonical).toBe("Bash");
    expect(seen.key).toBeNull();
    expect(seen.session).toBeNull();
  });

  it("reports exit and the end of stderr when the hook fails", async () => {
    const { app } = appWith(`process.stderr.write("boom: db locked"); process.exit(3);`);
    const outcome = await runAppToolAfterHook(app, hook(), buildAppToolAfterRequest(call(), app, "Bash"));
    expect(outcome).toMatchObject({ ok: false, code: "APP_HOOK_FAILED", exitCode: 3 });
    expect(outcome.ok ? "" : outcome.cause).toContain("boom: db locked");
  });

  it("kills a hook that outlives its timeout and says how long it waited", async () => {
    const { app, dir } = appWith(`
      import { writeFileSync } from "node:fs";
      await Bun.sleep(30_000);
      writeFileSync("late.txt", "ran to the end");
    `);
    const started = Date.now();
    const outcome = await runAppToolAfterHook(app, hook(300), buildAppToolAfterRequest(call(), app, "Bash"));
    expect(outcome).toMatchObject({ ok: false, code: "APP_HOOK_TIMEOUT" });
    expect(outcome.ok ? "" : outcome.cause).toContain("300 ms");
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(existsSync(join(dir, "late.txt"))).toBe(false);
  });

  it("reports a command it cannot run, without throwing", async () => {
    const { app } = appWith("");
    const broken = {
      ...app,
      manifest: { ...app.manifest, operations: { "afterdemo.after": { interface: "cli" } } },
    } as RaviAppManifestRecord;
    const outcome = await runAppToolAfterHook(broken, hook(), buildAppToolAfterRequest(call(), app, "Bash"));
    expect(outcome).toMatchObject({ ok: false, code: "APP_HOOK_SPAWN_FAILED" });
  });
});

describe("running the apps on a finished tool call", () => {
  function harness(apps: Record<string, RaviAppManifestRecord>, bound: string[]) {
    const events: AppToolAfterTraceEvent[] = [];
    return {
      events,
      deps: {
        bindings: () => bound.map(binding),
        manifest: (id: string) => {
          const found = apps[id];
          if (!found) throw new Error(`no app ${id}`);
          return found;
        },
        record: (event: AppToolAfterTraceEvent) => void events.push(event),
      },
    };
  }

  it("runs only the apps that are bound AND name the tool, and traces each", async () => {
    const bash = appWith(`await Bun.stdin.text();`, { id: "bashapp", match: { tools: ["Bash"] } });
    const reader = appWith(`await Bun.stdin.text();`, { id: "readerapp", match: { tools: ["Read"] } });
    const unbound = appWith(`await Bun.stdin.text();`, { id: "unbound" });
    const { events, deps } = harness({ bashapp: bash.app, readerapp: reader.app, unbound: unbound.app }, [
      "bashapp",
      "readerapp",
    ]);
    await runAppToolAfterHooks(call({ toolName: "exec_command" }), deps);
    expect(events.map((event) => event.appId)).toEqual(["bashapp"]);
    expect(events[0]?.outcome.ok).toBe(true);
  });

  it("runs nothing when the hook is off for the agent", async () => {
    const app = appWith(`await Bun.stdin.text();`, { id: "bashapp" });
    const { events, deps } = harness({ bashapp: app.app }, []);
    await runAppToolAfterHooks(call(), deps);
    expect(events).toEqual([]);
  });

  it("traces a failing app and still runs the others", async () => {
    const bad = appWith(`process.exit(2);`, { id: "badapp" });
    const good = appWith(`await Bun.stdin.text();`, { id: "goodapp" });
    const { events, deps } = harness({ badapp: bad.app, goodapp: good.app }, ["badapp", "goodapp"]);
    await runAppToolAfterHooks(call(), deps);
    const byApp = Object.fromEntries(events.map((event) => [event.appId, event.outcome]));
    expect(byApp.badapp).toMatchObject({ ok: false, code: "APP_HOOK_FAILED" });
    expect(byApp.goodapp).toMatchObject({ ok: true });
  });

  it("traces an app that is gone or whose manifest dropped the hook", async () => {
    const dropped = appWith(`await Bun.stdin.text();`, { id: "dropped" });
    const manifestWithoutHook = {
      ...dropped.app,
      manifest: { ...dropped.app.manifest, hooks: {} },
    } as RaviAppManifestRecord;
    const { events, deps } = harness({ dropped: manifestWithoutHook }, ["dropped", "gone"]);
    await runAppToolAfterHooks(call(), deps);
    const byApp = Object.fromEntries(events.map((event) => [event.appId, event.outcome]));
    expect(byApp.gone).toMatchObject({ ok: false, code: "APP_HOOK_SPAWN_FAILED" });
    expect(byApp.dropped).toMatchObject({ ok: false, code: "APP_HOOK_SPAWN_FAILED" });
  });

  it("runs the apps in parallel: two hooks that wait 700 ms take about 700 ms, not 1400", async () => {
    const slowA = appWith(`await Bun.stdin.text(); await Bun.sleep(700);`, { id: "slowa" });
    const slowB = appWith(`await Bun.stdin.text(); await Bun.sleep(700);`, { id: "slowb" });
    const { events, deps } = harness({ slowa: slowA.app, slowb: slowB.app }, ["slowa", "slowb"]);
    const started = Date.now();
    await runAppToolAfterHooks(call(), deps);
    const elapsed = Date.now() - started;
    expect(events).toHaveLength(2);
    expect(elapsed).toBeLessThan(1_300);
  });

  it("never throws when the trace itself fails", async () => {
    const app = appWith(`await Bun.stdin.text();`, { id: "bashapp" });
    const deps = {
      bindings: () => [binding("bashapp")],
      manifest: () => app.app,
      record: () => {
        throw new Error("trace db is down");
      },
    };
    await expect(runAppToolAfterHooks(call(), deps)).resolves.toBeUndefined();
  });
});

describe("the hook never holds the turn", () => {
  it("returns at once for a hook that sleeps for ten seconds, and traces it as a timeout afterwards", async () => {
    const sleeper = appWith(`await Bun.stdin.text(); await Bun.sleep(10_000);`, { id: "sleeper", timeoutMs: 400 });
    const events: AppToolAfterTraceEvent[] = [];
    const deps = {
      bindings: () => [binding("sleeper")],
      manifest: () => sleeper.app,
      record: (event: AppToolAfterTraceEvent) => void events.push(event),
    };
    const started = Date.now();
    fireAppToolAfterHooks(call(), deps);
    const returnedAfter = Date.now() - started;
    // The caller is not held: the call returned before the hook even started.
    expect(returnedAfter).toBeLessThan(50);
    expect(events).toEqual([]);
    for (let waited = 0; events.length === 0 && waited < 6_000; waited += 50) await sleep(50);
    expect(events).toHaveLength(1);
    expect(events[0]?.outcome).toMatchObject({ ok: false, code: "APP_HOOK_TIMEOUT" });
  });

  it("swallows a hook table that cannot be read", async () => {
    const deps = {
      bindings: () => {
        throw new Error("db locked");
      },
    };
    await expect(runAppToolAfterHooks(call(), deps)).resolves.toBeUndefined();
  });
});

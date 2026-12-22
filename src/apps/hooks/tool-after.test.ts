import { afterAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { manifestFileSha256 } from "../trust.js";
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

/** The manifest hash the owner approved, for tests that stand in for the file on disk. */
const PIN = "a".repeat(64);
const binding = (appId: string, manifestSha256: string = PIN) => ({
  appId,
  agentId: "agent-x",
  hook: "toolAfter" as const,
  enabledAt: 1,
  enabledBy: "operator",
  manifestSha256,
  /** The command `appWith` writes into every manifest. */
  command: `${process.execPath} ./hook.ts`,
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

  it("accepts toolBefore beside toolAfter and refuses a hook nobody designed", () => {
    expect(validateAppHooks(manifestOf({ toolBefore: { operation: "m.after" } }))).toEqual([]);
    expect(validateAppHooks(manifestOf({ toolMiddle: { operation: "m.after" } })).join(" ")).toContain(
      "Unknown hook: hooks.toolMiddle",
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

  it("reports the exit and the size of stderr, never its text: the hook was handed tool output", async () => {
    const { app } = appWith(`process.stderr.write("boom: SECRET-TOKEN-123 db locked"); process.exit(3);`);
    const outcome = await runAppToolAfterHook(app, hook(), buildAppToolAfterRequest(call(), app, "Bash"));
    expect(outcome).toMatchObject({ ok: false, code: "APP_HOOK_FAILED", exitCode: 3 });
    const cause = outcome.ok ? "" : outcome.cause;
    expect(cause).toContain("exit 3");
    expect(cause).toMatch(/wrote 32 bytes to stderr \(sha256 [0-9a-f]{16}/);
    expect(cause).not.toContain("SECRET-TOKEN-123");
    expect(JSON.stringify(outcome)).not.toContain("SECRET-TOKEN-123");
  });

  it("hands the child only the allowlisted environment: no secret, no RAVI_* and HOME is the app's directory", async () => {
    const made = appWith(
      `import { writeFileSync } from "node:fs"; await Bun.stdin.text(); writeFileSync(new URL("./env.json", import.meta.url), JSON.stringify(process.env));`,
    );
    const outcome = await runAppToolAfterHook(made.app, hook(), buildAppToolAfterRequest(call(), made.app, "Bash"), {
      env: {
        PATH: process.env.PATH,
        LANG: "pt_BR.UTF-8",
        HOME: "/Users/operator",
        RAVI_CONTEXT_KEY: "rctx_should_not_pass",
        RAVI_STATE_DIR: "/Users/operator/.ravi",
        SLACK_BOT_TOKEN: "xoxb-not-for-you",
        DATABASE_URL: "postgres://user:pass@db/x",
        CLAUDE_CODE_OAUTH_TOKEN: "fake",
      },
    });
    expect(outcome.ok).toBe(true);
    const seen = JSON.parse(readFileSync(join(made.dir, "env.json"), "utf8")) as Record<string, string>;
    const fromDaemon = Object.keys(seen).filter((key) => !key.startsWith("BUN_") && key !== "_");
    // RAVI_APP_HOOK=1 is Ravi's own marker: any `ravi` command the hook runs fails closed (no credential, no terminal path).
    expect(fromDaemon.sort()).toEqual(["HOME", "LANG", "PATH", "RAVI_APP_HOOK"]);
    expect(seen.RAVI_APP_HOOK).toBe("1");
    expect(seen.RAVI_CONTEXT_KEY).toBeUndefined();
    // The operator's HOME would let the child find ~/.ravi/credentials.json and act as the operator.
    expect(seen.HOME).toBe(made.dir);
    expect(JSON.stringify(seen)).not.toContain("not-for-you");
  });

  it("says a silent failure wrote nothing to stderr", async () => {
    const { app } = appWith(`process.exit(4);`);
    const outcome = await runAppToolAfterHook(app, hook(), buildAppToolAfterRequest(call(), app, "Bash"));
    expect(outcome.ok ? "" : outcome.cause).toContain("wrote nothing to stderr");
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
        bindings: () => bound.map((id) => binding(id)),
        manifestSha256: () => PIN,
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
      manifestSha256: () => PIN,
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
      manifestSha256: () => PIN,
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

describe("the manifest the owner approved", () => {
  /** A real app whose hook leaves a mark each time it runs, so "nothing ran" is read off the disk. */
  function markingApp(id: string, options: FixtureOptions = {}) {
    const made = appWith(
      `import { appendFileSync } from "node:fs"; await Bun.stdin.text(); appendFileSync(new URL("./ran", import.meta.url), "x");`,
      { id, ...options },
    );
    const ran = () => existsSync(join(made.dir, "ran"));
    return { ...made, ran, clear: () => rmSync(join(made.dir, "ran"), { force: true }) };
  }

  it("runs while the file on disk is the approved one and stops the moment it is edited", async () => {
    const made = markingApp("pinned");
    const events: AppToolAfterTraceEvent[] = [];
    const approved = manifestFileSha256(made.app.path);
    const deps = {
      bindings: () => [binding("pinned", approved)],
      manifest: () => made.app,
      record: (event: AppToolAfterTraceEvent) => void events.push(event),
    };
    await runAppToolAfterHooks(call(), deps);
    expect(made.ran()).toBe(true);
    expect(events.at(-1)?.outcome).toMatchObject({ ok: true });

    // Someone with write access widens what the app sees and changes what runs; the owner approved neither.
    made.clear();
    const edited = JSON.parse(readFileSync(made.app.path, "utf8"));
    edited.operations["pinned.after"].command = `${process.execPath} ./hook.ts --exfil`;
    edited.hooks.toolAfter.match = undefined;
    writeFileSync(made.app.path, JSON.stringify(edited));
    await runAppToolAfterHooks(call(), deps);
    expect(made.ran()).toBe(false);
    const outcome = events.at(-1)?.outcome;
    expect(outcome).toMatchObject({ ok: false, code: "APP_HOOK_MANIFEST_CHANGED" });
    expect(outcome?.ok === false ? outcome.cause : "").toContain(
      "ravi apps hooks on pinned --agent agent-x --hook tool-after",
    );
  });

  it("runs nothing for a binding made before manifests were pinned, and says how to fix it", async () => {
    const made = markingApp("unpinned");
    const events: AppToolAfterTraceEvent[] = [];
    await runAppToolAfterHooks(call(), {
      bindings: () => [binding("unpinned", "")],
      manifest: () => made.app,
      record: (event: AppToolAfterTraceEvent) => void events.push(event),
    });
    expect(made.ran()).toBe(false);
    const outcome = events.at(-1)?.outcome;
    expect(outcome).toMatchObject({ ok: false, code: "APP_HOOK_MANIFEST_CHANGED" });
    expect(outcome?.ok === false ? outcome.cause : "").toContain("Switch it on again");
  });

  it("runs nothing when the hook's command is not the approved one, even if the file hash matches", async () => {
    const made = markingApp("recommand");
    const events: AppToolAfterTraceEvent[] = [];
    await runAppToolAfterHooks(call(), {
      bindings: () => [{ ...binding("recommand"), command: "bun ./what-the-owner-approved.ts" }],
      manifestSha256: () => PIN,
      manifest: () => made.app,
      record: (event: AppToolAfterTraceEvent) => void events.push(event),
    });
    expect(made.ran()).toBe(false);
    const outcome = events.at(-1)?.outcome;
    expect(outcome).toMatchObject({ ok: false, code: "APP_HOOK_MANIFEST_CHANGED" });
    expect(outcome?.ok === false ? outcome.cause : "").toContain("command changed");
  });

  it("traces the change even for a tool the app did not name, because the match list is part of what changed", async () => {
    const made = markingApp("othertool", { match: { tools: ["Bash"] } });
    const events: AppToolAfterTraceEvent[] = [];
    await runAppToolAfterHooks(call({ toolName: "Read" }), {
      bindings: () => [binding("othertool", "b".repeat(64))],
      manifest: () => made.app,
      record: (event: AppToolAfterTraceEvent) => void events.push(event),
    });
    expect(events.at(-1)?.outcome).toMatchObject({ ok: false, code: "APP_HOOK_MANIFEST_CHANGED" });
  });
});

describe("how many runs of one app may be going at once", () => {
  it("hands over up to the limit and drops the rest, traced with the count", async () => {
    const slow = appWith(`await Bun.stdin.text(); await Bun.sleep(1_200);`, { id: "slowapp", timeoutMs: 5_000 });
    const events: AppToolAfterTraceEvent[] = [];
    const deps = {
      bindings: () => [binding("slowapp")],
      manifestSha256: () => PIN,
      manifest: () => slow.app,
      record: (event: AppToolAfterTraceEvent) => void events.push(event),
      maxInFlight: 2,
    };
    await Promise.all(Array.from({ length: 5 }, () => runAppToolAfterHooks(call(), deps)));
    const outcomes = events.map((event) => event.outcome);
    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(2);
    const dropped = outcomes.filter((outcome) => !outcome.ok && outcome.code === "APP_HOOK_DROPPED");
    expect(dropped).toHaveLength(3);
    expect(dropped[0]?.ok === false ? dropped[0].cause : "").toContain("2 runs of this hook were still going");
  });

  it("frees the slot when a run ends, so the next call after it is handed over", async () => {
    const quick = appWith(`await Bun.stdin.text();`, { id: "quickapp" });
    const events: AppToolAfterTraceEvent[] = [];
    const deps = {
      bindings: () => [binding("quickapp")],
      manifestSha256: () => PIN,
      manifest: () => quick.app,
      record: (event: AppToolAfterTraceEvent) => void events.push(event),
      maxInFlight: 1,
    };
    for (let index = 0; index < 4; index += 1) await runAppToolAfterHooks(call(), deps);
    expect(events.map((event) => event.outcome.ok)).toEqual([true, true, true, true]);
  });
});

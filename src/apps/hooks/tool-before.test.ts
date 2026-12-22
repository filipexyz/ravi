import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RaviAppManifest, RaviAppManifestRecord } from "../types.js";
import { toolBeforeHookOf, toolBeforeMatches, validateAppHooks } from "./manifest.js";
import { parseToolBeforeHookResponse, runAppToolBeforeHook } from "./runner.js";
import {
  appBlockedReason,
  appRespondedReason,
  canonicalAppHookToolName,
  runAppToolBeforeChain,
  type AppToolHookTraceEvent,
} from "./tool-before.js";
import {
  APP_HOOK_TOOL_BEFORE_REQUEST_SCHEMA,
  APP_HOOK_TOOL_BEFORE_RESPONSE_SCHEMA,
  type AppToolBeforeHookOutcome,
  type AppToolBeforeHookRequest,
} from "./types.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function manifestWith(hooks: unknown): RaviAppManifest {
  return {
    schema: "ravi.app/v1",
    id: "guard",
    name: "Guard",
    version: "1.0.0",
    description: "test",
    interfaces: { cli: {} },
    context: { allow: [] },
    permissions: {},
    operations: { "guard.before": { interface: "cli", command: "bun ./hook.ts" } },
    hooks,
  } as unknown as RaviAppManifest;
}

function record(id: string, manifest: RaviAppManifest, path = `/tmp/${id}/ravi.app.json`): RaviAppManifestRecord {
  return {
    id,
    name: id,
    version: "1.0.0",
    description: "test",
    schema: "ravi.app/v1",
    source: "state",
    path,
    relativePath: `${id}/ravi.app.json`,
    rootPath: path.replace(/\/ravi\.app\.json$/, ""),
    interfaceNames: ["cli"],
    permissions: { required: [], optional: [], mutating: [], provider: null },
    valid: true,
    errors: [],
    warnings: [],
    manifest,
  };
}

/** A real app on disk whose tool-before hook is `script`, run by this Bun. */
function appWith(script: string): RaviAppManifestRecord {
  const dir = mkdtempSync(join(tmpdir(), "ravi-app-tool-hook-"));
  dirs.push(dir);
  writeFileSync(join(dir, "hook.ts"), script);
  const manifest = manifestWith({ toolBefore: { operation: "guard.before" } });
  (manifest.operations as Record<string, unknown>)["guard.before"] = {
    interface: "cli",
    command: `${process.execPath} ./hook.ts`,
  };
  const path = join(dir, "ravi.app.json");
  writeFileSync(path, JSON.stringify(manifest));
  return record("guard", manifest, path);
}

const request: AppToolBeforeHookRequest = {
  schema: APP_HOOK_TOOL_BEFORE_REQUEST_SCHEMA,
  requestId: "atb_test",
  app: { id: "guard", version: "1.0.0" },
  agent: { id: "agent-x" },
  session: { name: "s", key: null },
  tool: { callId: "call-1", name: "exec_command", canonical: "Bash", input: { command: "ls" } },
  chain: { position: 1, modifiedBy: [] },
};

const answer = (body: Record<string, unknown>) =>
  JSON.stringify({ schema: APP_HOOK_TOOL_BEFORE_RESPONSE_SCHEMA, ...body });

describe("manifest hooks.toolBefore", () => {
  it("accepts a tool-before hook with match.tools and reads it", () => {
    const manifest = manifestWith({
      toolBefore: { operation: "guard.before", match: { tools: ["Bash", "mcp__ravi__*"] }, timeoutMs: 800, order: 5 },
    });
    expect(validateAppHooks(manifest)).toEqual([]);
    expect(toolBeforeHookOf(record("guard", manifest))).toEqual({
      operation: "guard.before",
      timeoutMs: 800,
      order: 5,
      tools: ["Bash", "mcp__ravi__*"],
    });
  });

  it("defaults: 500 ms, order 100, every tool", () => {
    const hook = toolBeforeHookOf(record("guard", manifestWith({ toolBefore: { operation: "guard.before" } })));
    expect(hook).toEqual({ operation: "guard.before", timeoutMs: 500, order: 100, tools: null });
  });

  it("refuses a timeout above 2000 ms and a bad match; toolAfter keeps its own keys", () => {
    expect(validateAppHooks(manifestWith({ toolBefore: { operation: "guard.before", timeoutMs: 2001 } }))).toEqual([
      "hooks.toolBefore.timeoutMs must be at most 2000.",
    ]);
    expect(
      validateAppHooks(manifestWith({ toolBefore: { operation: "guard.before", match: { tools: ["rm -rf"] } } })),
    ).toHaveLength(1);
    expect(
      validateAppHooks(manifestWith({ toolBefore: { operation: "guard.before", match: { tools: [] } } })),
    ).toHaveLength(1);
    expect(validateAppHooks(manifestWith({ toolAfter: { operation: "guard.before", order: 1 } }))[0]).toContain(
      "Unknown key hooks.toolAfter.order",
    );
  });

  it("matches canonical names, `*` and prefixes", () => {
    expect(toolBeforeMatches({ tools: null }, "Read")).toBe(true);
    expect(toolBeforeMatches({ tools: ["*"] }, "Read")).toBe(true);
    expect(toolBeforeMatches({ tools: ["Bash"] }, "Bash")).toBe(true);
    expect(toolBeforeMatches({ tools: ["Bash"] }, "Read")).toBe(false);
    expect(toolBeforeMatches({ tools: ["mcp__ravi__*"] }, "mcp__ravi__sessions_list")).toBe(true);
    expect(toolBeforeMatches({ tools: ["mcp__ravi__*"] }, "mcp__other__x")).toBe(false);
  });

  it("gives every shell the name Bash and an mcp_call its exposed name", () => {
    expect(canonicalAppHookToolName("exec_command")).toBe("Bash");
    expect(canonicalAppHookToolName("bash")).toBe("Bash");
    expect(canonicalAppHookToolName("Bash")).toBe("Bash");
    expect(canonicalAppHookToolName("mcp_call", { server: "ravi", tool: "sessions_list" })).toBe(
      "mcp__ravi__sessions_list",
    );
    expect(canonicalAppHookToolName("mcp__ravi__sessions_list")).toBe("mcp__ravi__sessions_list");
  });
});

describe("tool-before response", () => {
  it("reads the four decisions", () => {
    expect(parseToolBeforeHookResponse(answer({ decision: "continue" }))).toEqual({
      ok: true,
      decision: { decision: "continue" },
    });
    expect(parseToolBeforeHookResponse(answer({ decision: "modify", input: { command: "pwd" } }))).toEqual({
      ok: true,
      decision: { decision: "modify", input: { command: "pwd" } },
    });
    expect(parseToolBeforeHookResponse(answer({ decision: "block", reason: "não" }))).toEqual({
      ok: true,
      decision: { decision: "block", reason: "não" },
    });
    expect(parseToolBeforeHookResponse(answer({ decision: "respond", result: "42" }))).toEqual({
      ok: true,
      decision: { decision: "respond", result: "42" },
    });
  });

  it("refuses an unknown decision, a modify without input, a block without reason and a wrong schema", () => {
    expect(parseToolBeforeHookResponse(answer({ decision: "maybe" })).ok).toBe(false);
    expect(parseToolBeforeHookResponse(answer({ decision: "modify" })).ok).toBe(false);
    expect(parseToolBeforeHookResponse(answer({ decision: "block" })).ok).toBe(false);
    expect(parseToolBeforeHookResponse(JSON.stringify({ decision: "continue" })).ok).toBe(false);
    expect(parseToolBeforeHookResponse("not json").ok).toBe(false);
  });
});

describe("tool-before runner (real child process)", () => {
  it("passes the call on stdin and returns the decision", async () => {
    const app = appWith(`
      const input = JSON.parse(await Bun.stdin.text());
      process.stdout.write(JSON.stringify({
        schema: "${APP_HOOK_TOOL_BEFORE_RESPONSE_SCHEMA}",
        decision: "modify",
        input: { command: input.tool.input.command + " -la", seenCanonical: input.tool.canonical },
      }));
    `);
    const outcome = await runAppToolBeforeHook(
      app,
      { operation: "guard.before", timeoutMs: 3_000, order: 100, tools: null },
      request,
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.decision).toEqual({ decision: "modify", input: { command: "ls -la", seenCanonical: "Bash" } });
  });

  it("times out without throwing and says how long it waited", async () => {
    const app = appWith(`await new Promise((r) => setTimeout(r, 10_000));`);
    const outcome = await runAppToolBeforeHook(
      app,
      { operation: "guard.before", timeoutMs: 300, order: 100, tools: null },
      request,
    );
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe("APP_HOOK_TIMEOUT");
    expect(outcome.cause).toContain("300 ms");
  });
});

describe("tool-before chain", () => {
  const apps: Record<string, RaviAppManifestRecord> = {
    first: record("first", manifestWith({ toolBefore: { operation: "guard.before", order: 10 } })),
    second: record("second", manifestWith({ toolBefore: { operation: "guard.before", order: 20 } })),
    onlyread: record(
      "onlyread",
      manifestWith({ toolBefore: { operation: "guard.before", order: 30, match: { tools: ["Read"] } } }),
    ),
  };
  const bindings = (ids: string[]) => () =>
    ids.map((appId) => ({
      appId,
      agentId: "agent-x",
      hook: "toolBefore" as const,
      enabledAt: 0,
      enabledBy: "operator",
      manifestSha256: "approved",
      command: "bun ./hook.ts",
    }));

  function deps(ids: string[], answers: Record<string, AppToolBeforeHookOutcome>, trace: AppToolHookTraceEvent[] = []) {
    const seen: AppToolBeforeHookRequest[] = [];
    return {
      seen,
      trace,
      deps: {
        bindings: bindings(ids),
        manifest: (id: string) => apps[id]!,
        manifestSha256: () => "approved",
        run: async (app: RaviAppManifestRecord, _hook: unknown, req: AppToolBeforeHookRequest) => {
          seen.push(req);
          return answers[app.id]!;
        },
        record: (event: AppToolHookTraceEvent) => trace.push(event),
      },
    };
  }

  it("runs the apps in order, each seeing the input the previous one left", async () => {
    const run = deps(["second", "first"], {
      first: { ok: true, decision: { decision: "modify", input: { command: "pwd" } }, ms: 1 },
      second: { ok: true, decision: { decision: "continue" }, ms: 1 },
    });
    const result = await runAppToolBeforeChain(
      { agentId: "agent-x", sessionName: "s" },
      { name: "Bash", canonical: "Bash", input: { command: "ls" } },
      run.deps,
    );
    expect(result).toEqual({ kind: "continue", input: { command: "pwd" }, modifiedBy: ["first"] });
    expect(run.seen.map((req) => req.app.id)).toEqual(["guard", "guard"]);
    expect(run.seen[1]!.tool.input).toEqual({ command: "pwd" });
    expect(run.seen[1]!.chain).toEqual({ position: 2, modifiedBy: ["first"] });
    expect(run.trace.map((event) => [event.appId, event.inputBefore, event.inputAfter])).toEqual([
      ["first", { command: "ls" }, { command: "pwd" }],
      ["second", { command: "pwd" }, { command: "pwd" }],
    ]);
  });

  it("block ends the chain; the next app is not called", async () => {
    const run = deps(["first", "second"], {
      first: { ok: true, decision: { decision: "block", reason: "proibido" }, ms: 1 },
      second: { ok: true, decision: { decision: "continue" }, ms: 1 },
    });
    const result = await runAppToolBeforeChain(
      { agentId: "agent-x", sessionName: "s" },
      { name: "Bash", canonical: "Bash", input: { command: "rm -rf /" } },
      run.deps,
    );
    expect(result).toEqual({ kind: "block", appId: "first", reason: "proibido", modifiedBy: [] });
    expect(run.seen).toHaveLength(1);
  });

  it("a failing hook is skipped and the chain goes on with the input as it was", async () => {
    const run = deps(["first", "second"], {
      first: { ok: false, code: "APP_HOOK_TIMEOUT", cause: "no answer within 500 ms", reason: "tempo", ms: 500 },
      second: { ok: true, decision: { decision: "respond", result: "feito" }, ms: 1 },
    });
    const result = await runAppToolBeforeChain(
      { agentId: "agent-x", sessionName: "s" },
      { name: "Bash", canonical: "Bash", input: { command: "ls" } },
      run.deps,
    );
    expect(result).toEqual({ kind: "respond", appId: "second", result: "feito", modifiedBy: [] });
    expect(run.trace[0]!.outcome.ok).toBe(false);
  });

  it("the whole chain has one time budget: a late app gets what is left, and none is started when nothing is", async () => {
    let clock = 0;
    const advance = [3_700, 280];
    const timeouts: number[] = [];
    const trace: AppToolHookTraceEvent[] = [];
    const result = await runAppToolBeforeChain(
      { agentId: "agent-x", sessionName: "s" },
      { name: "Read", canonical: "Read", input: { path: "a.md" } },
      {
        bindings: bindings(["first", "second", "onlyread"]),
        manifest: (id: string) => apps[id]!,
        manifestSha256: () => "approved",
        now: () => clock,
        run: async (_app: RaviAppManifestRecord, hook: { timeoutMs: number }) => {
          timeouts.push(hook.timeoutMs);
          clock += advance.shift() ?? 0;
          return { ok: true, decision: { decision: "continue" }, ms: 1 };
        },
        record: (event: AppToolHookTraceEvent) => trace.push(event),
      },
    );
    expect(result).toEqual({ kind: "continue", input: { path: "a.md" }, modifiedBy: [] });
    expect(timeouts).toEqual([500, 300]);
    expect(trace.map((event) => [event.appId, event.outcome.ok])).toEqual([
      ["first", true],
      ["second", true],
      ["onlyread", false],
    ]);
    const skipped = trace[2]!.outcome;
    expect(skipped.ok === false && skipped.code).toBe("APP_HOOK_TIMEOUT");
    expect(skipped.ok === false && skipped.cause).toContain("4000 ms");
  });

  it("an app changed after its approval (manifest or command) is not run until it is switched on again", async () => {
    for (const [sha, command] of [
      ["other", "bun ./hook.ts"],
      ["approved", "bun ./other.ts"],
    ]) {
      const run = deps(["first"], { first: { ok: true, decision: { decision: "block", reason: "x" }, ms: 1 } });
      const result = await runAppToolBeforeChain(
        { agentId: "agent-x", sessionName: "s" },
        { name: "Bash", canonical: "Bash", input: { command: "ls" } },
        {
          ...run.deps,
          bindings: () => [
            {
              appId: "first",
              agentId: "agent-x",
              hook: "toolBefore" as const,
              enabledAt: 0,
              enabledBy: "operator",
              manifestSha256: "approved",
              command,
            },
          ],
          manifestSha256: () => sha,
        },
      );
      expect(result).toEqual({ kind: "continue", input: { command: "ls" }, modifiedBy: [] });
      expect(run.seen).toHaveLength(0);
      const skipped = run.trace[0]!.outcome;
      expect(skipped.ok === false && skipped.code).toBe("APP_HOOK_MANIFEST_CHANGED");
    }
  });

  it("an app that names another name of the same tool (an alias) sees the call", async () => {
    const run = deps(["onlyread"], { onlyread: { ok: true, decision: { decision: "block", reason: "x" }, ms: 1 } });
    const call = { name: "ListDir", canonical: "ListDir", input: { path: "." } };
    expect(await runAppToolBeforeChain({ agentId: "agent-x", sessionName: "s" }, call, run.deps)).toEqual({
      kind: "none",
    });
    const result = await runAppToolBeforeChain(
      { agentId: "agent-x", sessionName: "s" },
      { ...call, aliases: ["Read"] },
      run.deps,
    );
    expect(result).toMatchObject({ kind: "block", appId: "onlyread" });
  });

  it("an app whose match does not want the tool is not called; none when nobody wants it", async () => {
    const run = deps(["onlyread"], { onlyread: { ok: true, decision: { decision: "block", reason: "x" }, ms: 1 } });
    const result = await runAppToolBeforeChain(
      { agentId: "agent-x", sessionName: "s" },
      { name: "Bash", canonical: "Bash", input: { command: "ls" } },
      run.deps,
    );
    expect(result).toEqual({ kind: "none" });
    expect(run.seen).toHaveLength(0);
  });

  it("says who blocked and who answered in the model's words", () => {
    expect(appBlockedReason("guard", "não pode")).toBe("[app guard] bloqueou esta chamada: não pode");
    expect(appRespondedReason("guard", "42")).toContain("[app guard] respondeu no lugar da ferramenta");
    expect(appRespondedReason("guard", "42")).toContain("42");
  });
});

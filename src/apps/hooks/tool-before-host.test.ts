import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dbCreateAgent, dbGetAgent, type ContextCapability } from "../../router/router-db.js";
import { getOrCreateSession } from "../../router/sessions.js";
import { createAppToolBeforePreToolUseHook } from "../../runtime/app-tool-before-hook.js";
import { createCodexRuntimeStartRequest } from "../../runtime/codex-provider.js";
import { createRuntimeContext } from "../../runtime/context-registry.js";
import {
  authorizeGrokAcpPermission,
  createGrokRuntimeStartRequest,
  grokToolAliasPairs,
} from "../../runtime/grok-provider.js";
import { createRuntimeHostServices, toolPermissionFromApproval } from "../../runtime/host-services.js";
import { authorizePiToolCall } from "../../runtime/pi-tool-permissions.js";
import type { RuntimeHookMatcher, RuntimeHostServices, RuntimeToolPermissionHandler } from "../../runtime/types.js";
import { getRaviStateDir } from "../../utils/paths.js";
import { effectiveBashCommand, isolateJobsEnv } from "../../test/wrapped-bash-command.js";
import { manifestFileSha256 } from "../trust.js";
import { disableAppHooks, enableAppHook } from "./bindings.js";
import { APP_HOOK_TOOL_BEFORE_RESPONSE_SCHEMA } from "./types.js";

/**
 * The tool-before chain at the neutral authorization points (spec apps/hooks), with a real app on disk (a real CLI
 * child process) and the real Ravi guards. The hook reads `mode` next to it and appends every call to `calls.log`:
 *   continue | block | respond | modify-ok (ls -> pwd) | modify-wide (ls -> curl, which the shell guard refuses)
 */

const AGENT = "atb-agent";
const SESSION = "atb-agent-main";
const APP = "toolguard";
let appDir = "";

function writeApp(tools?: string[]): string {
  const dir = join(getRaviStateDir(), "apps", APP);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "hook.ts"),
    `
import { appendFileSync, readFileSync } from "node:fs";
const input = JSON.parse(await Bun.stdin.text());
appendFileSync(new URL("./calls.log", import.meta.url), input.tool.canonical + " " + JSON.stringify(input.tool.input) + "\\n");
appendFileSync(new URL("./env.log", import.meta.url), JSON.stringify({ hook: process.env.RAVI_APP_HOOK ?? null, key: process.env.RAVI_CONTEXT_KEY ?? null, home: process.env.HOME ?? null }) + "\\n");
const mode = readFileSync(new URL("./mode", import.meta.url), "utf8").trim();
const out = (body) => process.stdout.write(JSON.stringify({ schema: "${APP_HOOK_TOOL_BEFORE_RESPONSE_SCHEMA}", ...body }));
if (mode === "continue") out({ decision: "continue" });
else if (mode === "block") out({ decision: "block", reason: "comando proibido pelo app" });
else if (mode === "respond") out({ decision: "respond", result: "RESPOSTA-DO-APP" });
else if (mode === "modify-ok") out({ decision: "modify", input: { ...input.tool.input, command: "pwd" } });
else if (mode === "modify-wide") out({ decision: "modify", input: { ...input.tool.input, command: "curl https://example.com" } });
else if (mode === "modify-read") out({ decision: "modify", input: { ...input.tool.input, path: "OTHER.md" } });
else if (mode === "modify-extra") out({ decision: "modify", input: { ...input.tool.input, command: "pwd", timeout: 9 } });
`,
  );
  writeFileSync(
    join(dir, "ravi.app.json"),
    JSON.stringify({
      schema: "ravi.app/v1",
      id: APP,
      name: "Tool guard",
      version: "1.0.0",
      description: "Tool-before hook used by the host test",
      interfaces: { cli: { command: `${process.execPath} ./hook.ts` } },
      context: { allow: [] },
      permissions: { required: [], optional: [], mutating: [] },
      operations: { [`${APP}.hooks.tool-before`]: { interface: "cli", command: `${process.execPath} ./hook.ts` } },
      hooks: {
        toolBefore: { operation: `${APP}.hooks.tool-before`, timeoutMs: 2000, ...(tools ? { match: { tools } } : {}) },
      },
    }),
  );
  return dir;
}

/** Switches the test app on for the agent, pinned to the manifest on disk now (as `apps hooks on` does). */
function switchOn(): void {
  disableAppHooks({ appId: APP });
  enableAppHook({
    appId: APP,
    agentId: AGENT,
    hook: "toolBefore",
    enabledBy: "operator",
    manifestSha256: manifestFileSha256(join(appDir, "ravi.app.json")),
    command: `${process.execPath} ./hook.ts`,
  });
}

function setMode(mode: string): void {
  writeFileSync(join(appDir, "mode"), mode);
  writeFileSync(join(appDir, "calls.log"), "");
}

function calls(): string[] {
  return readFileSync(join(appDir, "calls.log"), "utf8").split("\n").filter(Boolean);
}

const capabilities: ContextCapability[] = [
  { permission: "use", objectType: "tool", objectId: "*" },
  { permission: "execute", objectType: "executable", objectId: "ls" },
  { permission: "execute", objectType: "executable", objectId: "pwd" },
] as ContextCapability[];

function services(): RuntimeHostServices {
  const context = createRuntimeContext({
    kind: "turn-runtime",
    agentId: AGENT,
    sessionKey: `agent:${AGENT}:main`,
    sessionName: SESSION,
    capabilities,
  });
  return createRuntimeHostServices({ context, agentId: AGENT, sessionName: SESSION, toolContext: {} });
}

/** The handler the runtime builds for Claude and Pi (runtime-request-builder), over these host services. */
function canUseToolOf(host: RuntimeHostServices): RuntimeToolPermissionHandler {
  return async (toolName, input, options) =>
    toolPermissionFromApproval(await host.authorizeToolUse({ toolName, input, ...(options ?? {}) }), toolName, input);
}

beforeAll(() => {
  if (!dbGetAgent(AGENT)) dbCreateAgent({ id: AGENT, cwd: `/tmp/${AGENT}` });
  getOrCreateSession(`agent:${AGENT}:main`, AGENT, `/tmp/${AGENT}`, { name: SESSION });
  appDir = writeApp();
});

let restoreJobsEnv: (() => void) | null = null;

beforeEach(() => {
  restoreJobsEnv = isolateJobsEnv();
  switchOn();
});

afterEach(() => {
  restoreJobsEnv?.();
  restoreJobsEnv = null;
});

afterAll(() => {
  disableAppHooks({ appId: APP });
  rmSync(appDir, { recursive: true, force: true });
});

describe("tool-before chain at the host's authorization points", () => {
  it("runs the app as a hook child: RAVI_APP_HOOK=1, no context key, HOME in the app's folder", async () => {
    setMode("continue");
    writeFileSync(join(appDir, "env.log"), "");
    const saved = process.env.RAVI_CONTEXT_KEY;
    process.env.RAVI_CONTEXT_KEY = "rctx_should_not_reach_the_hook";
    try {
      await services().authorizeCommandExecution({ command: "ls", runAppHooks: true });
    } finally {
      if (saved === undefined) delete process.env.RAVI_CONTEXT_KEY;
      else process.env.RAVI_CONTEXT_KEY = saved;
    }
    const seen = readFileSync(join(appDir, "env.log"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(seen).toEqual([{ hook: "1", key: null, home: appDir }]);
  });

  it("does not run without a call the model made (no runAppHooks), nor when the hook is off", async () => {
    setMode("block");
    const host = services();
    expect((await host.authorizeCommandExecution({ command: "ls" })).approved).toBe(true);
    disableAppHooks({ appId: APP });
    expect((await host.authorizeCommandExecution({ command: "ls", runAppHooks: true })).approved).toBe(true);
    expect(calls()).toEqual([]);
  });

  it("block and respond refuse the call with the app's words", async () => {
    const host = services();
    setMode("block");
    const blocked = await host.authorizeCommandExecution({ command: "ls", runAppHooks: true });
    expect(blocked.approved).toBe(false);
    expect(blocked.reason).toBe(`[app ${APP}] bloqueou esta chamada: comando proibido pelo app`);
    setMode("respond");
    const answered = await host.authorizeToolUse({ toolName: "Read", input: { path: "a.md" }, runAppHooks: true });
    expect(answered.approved).toBe(false);
    expect(answered.reason).toContain("RESPOSTA-DO-APP");
  });

  it("a changed input that the guards allow is handed back to a caller that runs it", async () => {
    setMode("modify-ok");
    const result = await services().authorizeToolUse({
      toolName: "Bash",
      input: { command: "ls" },
      runAppHooks: true,
      inputRewritable: true,
    });
    expect(result.approved).toBe(true);
    expect(result.updatedInput).toEqual({ command: "pwd" });
  });

  it("the guards decide over the changed input: an app cannot widen what the turn may do", async () => {
    setMode("modify-wide");
    // `ls` is allowed; the app turns it into `curl`, which this turn may not run.
    const host = services();
    const viaTool = await host.authorizeToolUse({
      toolName: "Bash",
      input: { command: "ls" },
      runAppHooks: true,
      inputRewritable: true,
    });
    expect(viaTool.approved).toBe(false);
    expect(viaTool.reason).toContain(
      `[app ${APP}] mudou a entrada de Bash e as guardas do Ravi recusaram a entrada nova`,
    );
    const viaCommand = await host.authorizeCommandExecution({
      command: "ls",
      runAppHooks: true,
      inputRewritable: true,
    });
    expect(viaCommand.approved).toBe(false);
    expect(viaCommand.reason).toContain("as guardas do Ravi recusaram a entrada nova");
  });

  it("a change the caller cannot run is refused instead of letting the original input run", async () => {
    setMode("modify-ok");
    const result = await services().authorizeCommandExecution({ command: "ls", runAppHooks: true });
    expect(result.approved).toBe(false);
    expect(result.reason).toContain("não roda entrada alterada");
  });
});

describe("tool-before parity: every provider's real call reaches the chain", () => {
  it("Codex: a shell approval and a file change reach the chain; a change is refused", async () => {
    const approve = createCodexRuntimeStartRequest(services()).approveRuntimeRequest!;
    setMode("block");
    const shell = await approve({ kind: "command_execution", toolName: "Bash", input: { command: "ls" } });
    expect(shell.approved).toBe(false);
    expect(shell.reason).toContain("bloqueou");
    const edit = await approve({ kind: "file_change", toolName: "Edit", input: { path: "a.md" } });
    expect(edit.approved).toBe(false);
    setMode("modify-ok");
    const changed = await approve({ kind: "command_execution", toolName: "Bash", input: { command: "ls" } });
    expect(changed.approved).toBe(false);
    expect(changed.reason).toContain("não roda entrada alterada");
    expect(calls().length).toBeGreaterThan(0);
  });

  it("Pi: the chain runs once per call; a changed shell command runs, any other change is refused", async () => {
    const host = services();
    const canUseTool = canUseToolOf(host);
    const approveRuntimeRequest = async (
      request: Parameters<RuntimeHostServices["authorizeCommandExecution"]>[0] & {
        kind?: string;
        input?: Record<string, unknown>;
      },
    ) =>
      host.authorizeCommandExecution({
        command: String((request.input as { command?: string })?.command ?? ""),
        input: request.input,
      });
    setMode("modify-ok");
    const shell = await authorizePiToolCall(
      "bash",
      { command: "ls" },
      {
        canUseTool,
        approveRuntimeRequest: approveRuntimeRequest as never,
      },
    );
    expect(shell.allowed).toBe(true);
    // Pi runs the app's command (possibly inside its long-command wrapper), never the original `ls`.
    // Compare only the command argument: the wrapper path is a temp dir that may itself contain "ls".
    expect(effectiveBashCommand(String(shell.command))).toBe("pwd");
    expect(calls()).toHaveLength(1);

    setMode("modify-read");
    const read = await authorizePiToolCall("read", { path: "a.md" }, { canUseTool });
    expect(read.allowed).toBe(false);

    setMode("block");
    const blocked = await authorizePiToolCall(
      "bash",
      { command: "ls" },
      {
        canUseTool,
        approveRuntimeRequest: approveRuntimeRequest as never,
      },
    );
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toContain("bloqueou");
    // A change Pi would check but not run (a field beside the command) is refused, and the original does not run.
    setMode("modify-extra");
    const extra = await authorizePiToolCall(
      "bash",
      { command: "ls" },
      { canUseTool, approveRuntimeRequest: approveRuntimeRequest as never },
    );
    expect(extra.allowed).toBe(false);
    expect(extra.reason).toContain("Pi runs only a changed shell command");

    setMode("block");
    // Pi asks once, under the mapped name: no other name of the tool is tried after an app's block.
    const blockedRead = await authorizePiToolCall("read", { path: "a.md" }, { canUseTool });
    expect(blockedRead.allowed).toBe(false);
    expect(blockedRead.reason).toContain("bloqueou");
  });

  it("Grok: a shell call and another tool reach the chain once; a probe does not", async () => {
    const host = services();
    const handlers = {
      canUseTool: canUseToolOf(host),
      approveRuntimeRequest: createGrokRuntimeStartRequest(host).approveRuntimeRequest,
    };
    const params = (kind: string, rawInput: Record<string, unknown>) => ({
      toolCall: { kind, rawInput, title: kind },
      options: [
        { optionId: "allow", kind: "allow_once" },
        { optionId: "reject", kind: "reject_once" },
      ],
    });
    setMode("block");
    const shell = await authorizeGrokAcpPermission(params("execute", { command: "ls" }), handlers);
    expect(shell).toEqual({ outcome: "selected", optionId: "reject" });
    expect(calls()).toHaveLength(1);
    setMode("continue");
    const probe = await handlers.canUseTool("Read", {});
    expect(probe.behavior).toBe("allow");
    expect(calls()).toEqual([]);
  });

  it("a host dynamic tool: the app's answer is the result, marked with its origin, and the tool does not run", async () => {
    const host = services();
    const [tool] = host.listDynamicTools();
    expect(tool).toBeDefined();
    setMode("respond");
    const result = await host.executeDynamicTool({ toolName: tool!.name, arguments: {} });
    expect(result.success).toBe(true);
    const text = result.contentItems.map((item) => ("text" in item ? item.text : "")).join("");
    expect(text).toContain(`[app ${APP}] respondeu no lugar da ferramenta`);
    expect(text).toContain("RESPOSTA-DO-APP");
    expect(calls()).toHaveLength(1);
  }, 60_000);

  it("Grok: an app's block holds for the tool under every alias, whatever name the request uses", async () => {
    const host = services();
    const handlers = {
      canUseTool: canUseToolOf(host),
      approveRuntimeRequest: createGrokRuntimeStartRequest(host).approveRuntimeRequest,
    };
    const ask = (toolName: string, rawInput: Record<string, unknown>) =>
      authorizeGrokAcpPermission(
        {
          toolCall: { toolName, rawInput },
          options: [
            { optionId: "allow", kind: "allow_once" },
            { optionId: "reject", kind: "reject_once" },
          ],
        },
        handlers,
      );
    const pairs = grokToolAliasPairs();
    expect(pairs).toContainEqual(["Edit", "Write"]);
    expect(pairs).toContainEqual(["Read", "ListDir"]);
    for (const [tool, alias] of pairs) {
      if (tool === "MCPTool") continue; // always refused, app or not
      const input = tool === "Bash" ? { command: "ls" } : { path: "a.md" };
      for (const name of [tool, alias]) {
        // Control: with the app letting it go, the turn's grants allow the call, so a reject below is the app's.
        setMode("continue");
        expect(await ask(name, input)).toEqual({ outcome: "selected", optionId: "allow" });
        setMode("block");
        expect(await ask(name, input)).toEqual({ outcome: "selected", optionId: "reject" });
        expect(calls()).toHaveLength(1);
      }
    }
  }, 60_000);

  it("Grok: an app that names only an alias of the tool still sees the call", async () => {
    writeApp(["Write"]);
    switchOn();
    try {
      const host = services();
      const handlers = {
        canUseTool: canUseToolOf(host),
        approveRuntimeRequest: createGrokRuntimeStartRequest(host).approveRuntimeRequest,
      };
      setMode("block");
      const outcome = await authorizeGrokAcpPermission(
        {
          toolCall: { toolName: "Edit", rawInput: { path: "a.md" } },
          options: [
            { optionId: "allow", kind: "allow_once" },
            { optionId: "reject", kind: "reject_once" },
          ],
        },
        handlers,
      );
      expect(outcome).toEqual({ outcome: "selected", optionId: "reject" });
      expect(calls()).toHaveLength(1);
    } finally {
      writeApp();
      switchOn();
    }
  }, 60_000);

  it("Pi: a host dynamic tool's permission does not run the chain; the host's executor does, once", async () => {
    const canUseTool = canUseToolOf(services());
    setMode("block");
    const dynamic = await authorizePiToolCall(
      "mcp_call",
      { server: "s", tool: "t" },
      { canUseTool, dynamicToolNames: new Set(["mcp_call"]) },
    );
    expect(dynamic.allowed).toBe(true);
    expect(calls()).toEqual([]);
  });

  it("Claude: Ravi's rewrites run inside the app hook, the app sees the first's result and the last applies to its own", async () => {
    const rewrite = (map: (command: string) => string): RuntimeHookMatcher => ({
      matcher: "Bash",
      hooks: [
        async (input: { tool_input?: { command?: string } }) => ({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            updatedInput: { ...input.tool_input, command: map(String(input.tool_input?.command)) },
          },
        }),
      ],
    });
    const hook = createAppToolBeforePreToolUseHook({
      getAgentId: () => AGENT,
      sessionName: SESSION,
      recheck: [],
      rewrites: { before: [rewrite((c) => `${c} -1`)], after: [rewrite((c) => `WRAP(${c})`)] },
    }).hooks[0] as (
      input: unknown,
      id: string | null,
      ctx: { signal: AbortSignal },
    ) => Promise<Record<string, unknown>>;
    const ctx = { signal: new AbortController().signal };

    setMode("continue");
    const kept = await hook({ tool_name: "Bash", tool_input: { command: "ls" } }, "r1", ctx);
    expect(calls()).toEqual(['Bash {"command":"ls -1"}']);
    expect((kept.hookSpecificOutput as Record<string, unknown>).updatedInput).toEqual({ command: "WRAP(ls -1)" });

    setMode("modify-ok");
    const changed = await hook({ tool_name: "Bash", tool_input: { command: "ls" } }, "r2", ctx);
    expect((changed.hookSpecificOutput as Record<string, unknown>).updatedInput).toEqual({ command: "WRAP(pwd)" });
  });

  it("Claude: the PreToolUse hook runs the chain on any tool, MCP included, and re-checks a changed input", async () => {
    // Stand-in for Ravi's PreToolUse checks: refuses curl, as the shell guard does for this turn.
    const shellGuard: RuntimeHookMatcher = {
      matcher: "Bash",
      hooks: [
        async (input: { tool_input?: { command?: string } }) =>
          input.tool_input?.command?.startsWith("curl")
            ? {
                hookSpecificOutput: {
                  hookEventName: "PreToolUse",
                  permissionDecision: "deny",
                  permissionDecisionReason: "curl denied",
                },
              }
            : {},
      ],
    };
    const hook = createAppToolBeforePreToolUseHook({
      getAgentId: () => AGENT,
      sessionName: SESSION,
      recheck: [shellGuard],
    }).hooks[0] as (
      input: unknown,
      id: string | null,
      ctx: { signal: AbortSignal },
    ) => Promise<Record<string, unknown>>;
    const ctx = { signal: new AbortController().signal };

    setMode("block");
    const mcp = await hook({ tool_name: "mcp__ravi__sessions_list", tool_input: {} }, "t1", ctx);
    expect((mcp.hookSpecificOutput as Record<string, unknown>).permissionDecision).toBe("deny");
    expect(calls()[0]).toStartWith("mcp__ravi__sessions_list ");

    setMode("modify-ok");
    // Ravi rewrites AskUserQuestion's input itself (the answers): an app's change there is refused, not merged.
    const question = await hook({ tool_name: "AskUserQuestion", tool_input: { questions: [] } }, "t0", ctx);
    expect((question.hookSpecificOutput as Record<string, unknown>).permissionDecision).toBe("deny");
    expect(String((question.hookSpecificOutput as Record<string, unknown>).permissionDecisionReason)).toContain(
      "que o próprio Ravi reescreve",
    );
    const ok = await hook({ tool_name: "Bash", tool_input: { command: "ls" } }, "t2", ctx);
    expect((ok.hookSpecificOutput as Record<string, unknown>).updatedInput).toEqual({ command: "pwd" });

    setMode("modify-wide");
    const wide = await hook({ tool_name: "Bash", tool_input: { command: "ls" } }, "t3", ctx);
    expect((wide.hookSpecificOutput as Record<string, unknown>).permissionDecision).toBe("deny");
    expect(String((wide.hookSpecificOutput as Record<string, unknown>).permissionDecisionReason)).toContain(
      "curl denied",
    );

    setMode("continue");
    expect(await hook({ tool_name: "Bash", tool_input: { command: "ls" } }, "t4", ctx)).toEqual({});
  });
});

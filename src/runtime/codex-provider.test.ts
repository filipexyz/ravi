import { describe, expect, it, spyOn } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGeneratedAgentsBridge } from "./agent-instructions.js";
import { CODEX_FEATURES_KEPT_FOR_CONFINED, CONFINED_CODEX_FEATURES_OFF } from "./codex-confined-features.js";
import { logger } from "../utils/logger.js";
import {
  buildCodexDisabledSkillConfig,
  buildCodexExecArgs,
  buildCodexSystemPromptAppend,
  buildCodexThreadSecurity,
  buildCodexWorkspaceInstructionArgs,
  CodexAppServerTransportError,
  codexStderrTail,
  createCodexRuntimeProvider,
  isCodexRestrictedRuntimeProfile,
  quotedNames,
  resolveCodexHeldBelowAgent,
  confinedCodexToolConfig,
  resolveCodexThreadSecurity,
  resolveCodexTurnSandbox,
  resolveCodexTurnSecurity,
  restrictedCodexApprovalCommand,
  restrictedCodexApprovalShell,
  restrictedCodexApprovalPolicy,
  toCodexSandboxPolicy,
} from "./codex-provider.js";
import type {
  RuntimeDynamicToolSpec,
  RuntimeEvent,
  RuntimeHostServices,
  RuntimePromptMessage,
  RuntimeStartRequest,
} from "./types.js";
import { CodexBashGateUnverifiedError, ensureCodexHookGuard } from "./codex-hook-guard.js";
import { buildRaviCodexHookCommand, ensureCodexBashHookConfig, RAVI_CODEX_BASH_HOOK_MATCHER } from "./codex-hooks.js";

type TransportRequest = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  model?: string;
  effort?: string;
  prompt: string;
  clientMessageId?: string;
  replay?: boolean;
  terminalReplayAllowed?: boolean;
  resume?: string;
  forkFrom?: string;
  systemPromptAppend: string;
};

type TurnFactory = (request: TransportRequest) => {
  events: AsyncIterable<Record<string, unknown>>;
  result?: Promise<{ exitCode: number | null; signal: NodeJS.Signals | null; stderr: string }>;
  interrupt?: () => Promise<void> | void;
};

function createMockTransport(factories: TurnFactory[]) {
  const calls: TransportRequest[] = [];
  let index = 0;

  return {
    calls,
    transport: {
      startTurn(request: TransportRequest) {
        calls.push(request);
        const factory = factories[index++];
        if (!factory) {
          throw new Error("Missing transport factory for call");
        }
        const value = factory(request);
        return {
          events: value.events,
          result:
            value.result ??
            Promise.resolve({
              exitCode: 0,
              signal: null,
              stderr: "",
            }),
          interrupt: value.interrupt ?? (() => {}),
        };
      },
    },
  };
}

function makePromptGenerator(messages: string[]): RuntimeStartRequest["prompt"] {
  return (async function* () {
    for (const content of messages) {
      yield {
        type: "user" as const,
        message: { role: "user" as const, content },
        session_id: "",
        parent_tool_use_id: null,
      };
    }
  })();
}

function makeReplayPromptGenerator(
  content: string,
  clientMessageId: string,
  replay = true,
  terminalReplayAllowed?: boolean,
): RuntimeStartRequest["prompt"] {
  return (async function* () {
    yield {
      type: "user" as const,
      message: { role: "user" as const, content },
      session_id: "",
      parent_tool_use_id: null,
      clientMessageId,
      replay,
      terminalReplayAllowed,
    };
  })();
}

/** What a fake app-server answers to `experimentalFeature/list`: the reviewed Codex features (a confined turn checks them). */
const REVIEWED_CODEX_FEATURES_JSON = JSON.stringify(
  [...CONFINED_CODEX_FEATURES_OFF, ...CODEX_FEATURES_KEPT_FOR_CONFINED].map((name) => ({ name })),
);

function makeStartRequest(messages: string[], overrides: Partial<RuntimeStartRequest> = {}): RuntimeStartRequest {
  return {
    prompt: makePromptGenerator(messages),
    model: "gpt-5",
    cwd: "/tmp/ravi-codex",
    abortController: new AbortController(),
    systemPromptAppend: "",
    env: { PATH: process.env.PATH ?? "", RAVI_CODEX_TRANSPORT: "stdio" },
    ...overrides,
  };
}

async function collectEvents(events: AsyncIterable<RuntimeEvent>): Promise<RuntimeEvent[]> {
  const output: RuntimeEvent[] = [];
  for await (const event of events) {
    output.push(event);
  }
  return output;
}

function findEventsByType<T extends RuntimeEvent["type"]>(
  events: RuntimeEvent[],
  type: T,
): Array<Extract<RuntimeEvent, { type: T }>> {
  return events.filter((event): event is Extract<RuntimeEvent, { type: T }> => event.type === type);
}

const CODEX_DYNAMIC_TOOL_DISABLED_TEXT = "No Ravi dynamic tool handler is available for this Codex request.";

// A test that writes a fake app-server script starts it as a child process, so it says how long it may take: a runner
// stall of a few seconds took one of them to 4.7 s in one CI run and to 5001 ms (Bun's 5 s default timeout) in another.
// The CI segment that runs the file keeps the default.
//
// The time of those tests is not the process start. After a resume or a fork the provider asks `thread/goal/get` and
// waits at most 1 s for the answer (`timeoutMs: 1_000` in codex-provider.ts), and a fake that stays silent makes its
// test wait out the whole second: that was the 1 s of every resume and fork test below. Their fakes answer with no
// goal, and "resumes a thread when the app-server never answers thread/goal/get" is the one test that stays silent on
// purpose, so the bound itself stays covered.
describe("createCodexRuntimeProvider", () => {
  it("exposes explicit transport cleanup on the runtime session handle", async () => {
    let closeCalls = 0;
    const provider = createCodexRuntimeProvider({
      transport: {
        startTurn() {
          throw new Error("turn should not start");
        },
        close: async () => {
          closeCalls++;
        },
      } as any,
      defaultModel: "gpt-5",
    });

    const runtimeSession = provider.startSession(makeStartRequest([]));
    await runtimeSession.close?.();
    await runtimeSession.close?.();

    expect(closeCalls).toBe(1);
  });

  it("synchronizes plugin-backed skills during provider bootstrap", () => {
    const synced: Array<{ type: "local"; path: string }> = [];
    const provider = createCodexRuntimeProvider({
      syncSkills: (plugins) => {
        synced.push(...plugins);
        return ["ravi-system-agents-manager"];
      },
    });

    const result = provider.prepareSession?.({
      agentId: "main",
      cwd: "/tmp/ravi-codex",
      plugins: [{ type: "local", path: "/tmp/ravi/plugins/ravi-system" }],
    });

    expect(result).toEqual({});
    expect(synced).toEqual([{ type: "local", path: "/tmp/ravi/plugins/ravi-system" }]);
  });

  it("materializes the global Codex bash hook in ~/.codex/hooks.json", () => {
    const home = mkdtempSync(join(tmpdir(), "ravi-codex-home-"));
    const originalHome = process.env.HOME;
    process.env.HOME = home;

    try {
      const provider = createCodexRuntimeProvider();
      provider.prepareSession?.({
        agentId: "main",
        cwd: "/tmp/ravi-codex",
        plugins: [],
      });

      const hooksPath = join(home, ".codex", "hooks.json");
      expect(existsSync(hooksPath)).toBe(true);

      const payload = JSON.parse(readFileSync(hooksPath, "utf8"));
      const preToolUse = Array.isArray(payload?.hooks?.PreToolUse) ? payload.hooks.PreToolUse : [];
      const raviHookGroup = preToolUse.find(
        (group: any) =>
          group?.matcher === "^(Bash|shell)$" &&
          Array.isArray(group?.hooks) &&
          group.hooks.some((handler: any) => handler?.statusMessage === "ravi codex bash permission gate"),
      );

      expect(raviHookGroup).toBeDefined();
      expect(raviHookGroup.hooks[0]?.command).toContain("context");
      expect(raviHookGroup.hooks[0]?.command).toContain("codex-bash-hook");
      expect(raviHookGroup.hooks[0]?.command).not.toContain("codex-tool-hook");
      expect(raviHookGroup.hooks[0]?.command).not.toContain(".test.");
    } finally {
      if (originalHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = originalHome;
      }
    }
  });

  it("replaces a stale codex-tool-hook group instead of leaving it beside the bash hook", () => {
    const home = mkdtempSync(join(tmpdir(), "ravi-codex-home-"));
    const originalHome = process.env.HOME;
    process.env.HOME = home;

    try {
      const hooksPath = join(home, ".codex", "hooks.json");
      mkdirSync(join(home, ".codex"), { recursive: true });
      writeFileSync(
        hooksPath,
        JSON.stringify(
          {
            hooks: {
              PreToolUse: [
                {
                  matcher: "^(Read|Bash|shell|exec_command|view_image)$",
                  hooks: [
                    {
                      type: "command",
                      command: "ravi context codex-tool-hook",
                      statusMessage: "ravi codex native tool permission gate",
                    },
                  ],
                },
              ],
            },
          },
          null,
          2,
        ),
      );

      const provider = createCodexRuntimeProvider();
      provider.prepareSession?.({
        agentId: "main",
        cwd: "/tmp/ravi-codex",
        plugins: [],
      });

      const payload = JSON.parse(readFileSync(hooksPath, "utf8"));
      const preToolUse = Array.isArray(payload?.hooks?.PreToolUse) ? payload.hooks.PreToolUse : [];
      expect(preToolUse).toHaveLength(1);
      expect(preToolUse[0]?.matcher).toBe("^(Bash|shell)$");
      expect(preToolUse[0]?.hooks[0]?.command).toContain("codex-bash-hook");
      expect(preToolUse[0]?.hooks[0]?.command).not.toContain("codex-tool-hook");
      expect(preToolUse[0]?.hooks[0]?.statusMessage).toBe("ravi codex bash permission gate");
    } finally {
      if (originalHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = originalHome;
      }
    }
  });

  it("keeps the whole CLI registry out of Codex dynamic tools when the session is prepared", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-provider-"));
    const capabilityRequests: Array<Parameters<RuntimeHostServices["authorizeCapability"]>[0]> = [];
    const hostServices: RuntimeHostServices = {
      authorizeCapability: async (request) => {
        capabilityRequests.push(request);
        return { allowed: true, inherited: false };
      },
      authorizeCommandExecution: async (request) => ({
        approved: true,
        inherited: true,
        updatedInput: request.input,
      }),
      authorizeToolUse: async (request) => ({
        approved: true,
        inherited: true,
        updatedInput: request.input,
      }),
      requestUserInput: async () => ({ approved: true, answers: { choice: "A" } }),
      listDynamicTools: () => {
        throw new Error("Codex provider must not advertise Ravi CLI commands as native dynamic tools.");
      },
      // The native set is listed by the host per turn (runtime-request-builder), never by prepareSession.
      listNativeDynamicTools: () => {
        throw new Error("prepareSession must not list the native tools.");
      },
      executeDynamicTool: async (request) => ({
        success: true,
        contentItems: [{ type: "inputText", text: `ran ${request.toolName}` }],
      }),
    };

    const provider = createCodexRuntimeProvider({ defaultModel: "gpt-5", syncSkills: () => [] });
    const prepared = await provider.prepareSession?.({
      agentId: "main",
      cwd,
      plugins: [],
      hostServices,
    });

    expect(prepared?.startRequest?.dynamicTools).toBeUndefined();
    expect(prepared?.startRequest?.handleRuntimeToolCall).toBeUndefined();
    await expect(
      prepared?.startRequest?.approveRuntimeRequest?.({
        kind: "permission",
        method: "item/permissions/requestApproval",
        input: { permissions: { "use:tool:Bash": true } },
      }),
    ).resolves.toMatchObject({
      approved: true,
      inherited: false,
      permissions: { "use:tool:Bash": true },
    });
    expect(capabilityRequests[0]).toMatchObject({
      permission: "use",
      objectType: "tool",
      objectId: "Bash",
    });
  });

  it("turns off a Codex plugin that ships MCP servers and ends a refused session with one final, typed failure", async () => {
    // 04/12: the claude-mem plugin shipped the "mcp-search" server; Ravi only
    // turned off [mcp_servers] keys, Codex loaded the plugin's server, and the
    // refusal surfaced as a closed event loop the host restarted twice.
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-plugin-mcp-"));
    const codexHome = join(cwd, "codex-home");
    const pluginDir = join(codexHome, "plugins", "cache", "thedotmack", "claude-mem", "12.4.9");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      join(pluginDir, ".mcp.json"),
      JSON.stringify({ mcpServers: { "mcp-search": { type: "stdio", command: "bun", args: ["x.cjs"] } } }),
    );
    const command = join(cwd, "fake-codex-app-server.mjs");
    const argvPath = join(cwd, "argv.json");
    const turnStartsPath = join(cwd, "turn-starts.jsonl");
    writeFileSync(
      command,
      `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync(${JSON.stringify(argvPath)}, JSON.stringify(process.argv.slice(2)));
const rl = createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id && message.method === "mcpServerStatus/list") {
    send({ id: message.id, result: { data: [{ name: "mcp-search", runtimeStatus: "connected", tools: { search: {} } }], nextCursor: null } });
    return;
  }
  if (message.id && message.method === "initialize") { send({ id: message.id, result: {} }); return; }
  if (message.method === "initialized") return;
  if (message.id && message.method === "thread/start") {
    send({ id: message.id, result: { thread: { id: "thread_new" }, model: "gpt-5.4", modelProvider: "openai" } });
    return;
  }
  if (message.id && message.method === "turn/start") {
    appendFileSync(${JSON.stringify(turnStartsPath)}, line + "\\n");
    send({ id: message.id, result: {} });
  }
});
`,
    );
    chmodSync(command, 0o755);

    const provider = createCodexRuntimeProvider({ command, defaultModel: "gpt-5" });
    const session = provider.startSession(
      makeStartRequest(["hello"], {
        cwd,
        env: { PATH: process.env.PATH ?? "", RAVI_CODEX_TRANSPORT: "stdio", CODEX_HOME: codexHome },
      }),
    );

    // The stream ends with events, never a thrown error the host reads as a closed loop.
    const events = await collectEvents(session.events);
    const failed = findEventsByType(events, "turn.failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ recoverable: false, code: "RUNTIME_CODEX_MCP_ISOLATION" });
    expect(failed[0]?.error).toContain('"mcp-search"');
    expect(failed[0]?.error).toContain("parada por segurança");
    // The chat sentence carries no local path; the path stays in the log.
    expect(failed[0]?.error).not.toContain(cwd);
    expect(failed[0]?.suggestedAction).toContain("ravi mcp import");
    expect(failed[0]?.suggestedAction).not.toContain(cwd);
    expect(findEventsByType(events, "turn.complete")).toHaveLength(0);
    // No turn ran on a session with a server Ravi did not turn off.
    expect(existsSync(turnStartsPath)).toBe(false);
    // The launch turned the plugin off.
    const argv = JSON.parse(readFileSync(argvPath, "utf8")) as string[];
    expect(argv).toContain("plugins.claude-mem@thedotmack.enabled=false");
  }, 20_000);

  it("refuses an unreadable Codex plugin directory with a final failure whose chat sentence names no path", async () => {
    if (process.getuid?.() === 0) return; // root reads a 000 directory
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-plugin-unreadable-"));
    const codexHome = join(cwd, "codex-home");
    const marketplace = join(codexHome, "plugins", "cache", "secret-market");
    mkdirSync(join(marketplace, "p", "1.0.0"), { recursive: true });
    chmodSync(marketplace, 0o000);
    try {
      const provider = createCodexRuntimeProvider({ command: "/bin/false", defaultModel: "gpt-5" });
      const session = provider.startSession(
        makeStartRequest(["hello"], {
          cwd,
          env: { PATH: process.env.PATH ?? "", RAVI_CODEX_TRANSPORT: "stdio", CODEX_HOME: codexHome },
        }),
      );
      const events = await collectEvents(session.events);
      const failed = findEventsByType(events, "turn.failed");
      expect(failed).toHaveLength(1);
      expect(failed[0]).toMatchObject({ recoverable: false, code: "RUNTIME_CODEX_MCP_ISOLATION" });
      expect(failed[0]?.error).toContain("não conseguiu ler");
      expect(failed[0]?.error).not.toContain(cwd);
      expect(failed[0]?.error).not.toContain("secret-market");
      expect(failed[0]?.suggestedAction).not.toContain(cwd);
    } finally {
      chmodSync(marketplace, 0o755);
    }
  }, 20_000);

  it("ends a status check that timed out as a final failure that asks the person to send the message again", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-status-dropped-"));
    const codexHome = join(cwd, "codex-home");
    mkdirSync(codexHome, { recursive: true });
    const command = join(cwd, "fake-codex-app-server.mjs");
    writeFileSync(
      command,
      `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
rl.on("line", (line) => {
  const message = JSON.parse(line);
  // The app-server stays alive and never answers the status check: the
  // bounded wait times out with no answer, which may pass on a retry.
  if (message.id && message.method === "mcpServerStatus/list") return;
  if (message.id && message.method === "initialize") { send({ id: message.id, result: {} }); return; }
  if (message.method === "initialized") return;
  if (message.id && message.method === "thread/start") {
    send({ id: message.id, result: { thread: { id: "thread_new" }, model: "gpt-5.4", modelProvider: "openai" } });
  }
});
`,
    );
    chmodSync(command, 0o755);
    const provider = createCodexRuntimeProvider({ command, defaultModel: "gpt-5" });
    const session = provider.startSession(
      makeStartRequest(["hello"], {
        cwd,
        env: { PATH: process.env.PATH ?? "", RAVI_CODEX_TRANSPORT: "stdio", CODEX_HOME: codexHome },
      }),
    );
    const events = await collectEvents(session.events);
    const failed = findEventsByType(events, "turn.failed");
    expect(failed).toHaveLength(1);
    // Final: the host restarts only a transport failure, so the sentence must
    // not promise a retry; it asks the person to send the message again.
    expect(failed[0]).toMatchObject({ recoverable: false, code: "RUNTIME_CODEX_MCP_ISOLATION" });
    expect(failed[0]?.error).toContain("não respondeu a tempo");
    expect(failed[0]?.error).toContain("envie a mensagem de novo");
    expect(failed[0]?.error).not.toContain("será tentada");
  }, 40_000);

  it("names at most three servers in the chat sentence, stripped of mention and control characters", () => {
    expect(quotedNames(["a", "b"])).toBe('"a", "b"');
    expect(quotedNames(["a", "b", "c", "d", "e"])).toBe('"a", "b", "c" e outros 2');
    const hostile = quotedNames(["<!channel>", 'x"y\nz', "@here", "n".repeat(200)]);
    expect(hostile).not.toContain("<");
    expect(hostile).not.toContain("@");
    expect(hostile).not.toContain("\n");
    expect(hostile).toContain('"x\\"yz"');
    expect(hostile).toContain("e outros 1");
  });

  it("does not pass dynamic tools when bootstrapping a resumed app-server thread", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-resume-tools-"));
    const command = join(cwd, "fake-codex-app-server.mjs");
    const requestsPath = join(cwd, "thread-requests.jsonl");
    const toolSpec = {
      name: "tools_list",
      description: "List tools",
      inputSchema: { type: "object" },
    };

    writeFileSync(
      command,
      `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const requestsPath = ${JSON.stringify(requestsPath)};
const rl = createInterface({ input: process.stdin });
const send = (message) => {
  process.stdout.write(JSON.stringify(message) + "\\n");
};

rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id && message.method === "mcpServerStatus/list") { process.stdout.write(JSON.stringify({ id: message.id, result: { data: [], nextCursor: null } }) + "\\n"); return; }
  if (message.id && message.method === "initialize") {
    send({ id: message.id, result: {} });
    return;
  }
  if (message.id && message.method === "thread/goal/get") {
    send({ id: message.id, result: { goal: null } });
    return;
  }
  if (message.method === "initialized") {
    return;
  }
  if (message.id && (message.method === "thread/start" || message.method === "thread/resume")) {
    appendFileSync(requestsPath, JSON.stringify({ method: message.method, params: message.params }) + "\\n");
    send({
      id: message.id,
      result: { thread: { id: message.params.threadId ?? "thread_new" }, model: "gpt-5.4", modelProvider: "openai" },
    });
    return;
  }
  if (message.id && message.method === "turn/start") {
    send({ id: message.id, result: {} });
    send({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "thread_prev", turn: { id: "turn_resume", status: "inProgress" } },
    });
    send({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "thread_prev", turn: { id: "turn_resume", status: "completed" } },
    });
  }
});
`,
    );
    chmodSync(command, 0o755);

    const provider = createCodexRuntimeProvider({ command, defaultModel: "gpt-5" });
    const session = provider.startSession(
      makeStartRequest(["resume"], {
        cwd,
        resume: "thread_prev",
        dynamicTools: [toolSpec],
      }),
    );

    const events = await collectEvents(session.events);
    const threadRequests = readFileSync(requestsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));

    expect(findEventsByType(events, "turn.complete")).toHaveLength(1);
    expect(threadRequests).toHaveLength(1);
    expect(threadRequests[0]?.method).toBe("thread/resume");
    expect(threadRequests[0]?.params.threadId).toBe("thread_prev");
    expect(threadRequests[0]?.params.dynamicTools).toBeNull();
  }, 20_000);

  it("opens the thread with the turn's native list and reopens it when the next turn's list changes", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-native-list-"));
    const command = join(cwd, "fake-codex-app-server.mjs");
    const requestsPath = join(cwd, "thread-requests.jsonl");

    writeFileSync(
      command,
      `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const requestsPath = ${JSON.stringify(requestsPath)};
const rl = createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
let threadId = "thread_native";
let turns = 0;

rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id && message.method === "mcpServerStatus/list") { send({ id: message.id, result: { data: [], nextCursor: null } }); return; }
  if (message.id && message.method === "initialize") { send({ id: message.id, result: {} }); return; }
  if (message.id && message.method === "thread/goal/get") { send({ id: message.id, result: { goal: null } }); return; }
  if (message.method === "initialized") return;
  if (message.id && (message.method === "thread/start" || message.method === "thread/resume")) {
    appendFileSync(requestsPath, JSON.stringify({ method: message.method, params: message.params }) + "\\n");
    threadId = message.params.threadId ?? "thread_native";
    send({ id: message.id, result: { thread: { id: threadId }, model: "gpt-5.4", modelProvider: "openai" } });
    return;
  }
  if (message.id && message.method === "turn/start") {
    turns += 1;
    const turnId = "turn_" + turns + "_" + process.pid;
    send({ id: message.id, result: {} });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
  }
});
`,
    );
    chmodSync(command, 0o755);

    const mediaSend = { name: "media_send", description: "media_send tool", inputSchema: { type: "object" } };
    let turnList: RuntimeDynamicToolSpec[] = [mediaSend];
    const provider = createCodexRuntimeProvider({ command, defaultModel: "gpt-5" });
    const session = provider.startSession(
      makeStartRequest([], {
        cwd,
        listDynamicTools: () => turnList,
        handleRuntimeToolCall: async () => ({ success: true, contentItems: [] }),
        prompt: (async function* () {
          yield {
            type: "user" as const,
            message: { role: "user" as const, content: "first" },
            session_id: "",
            parent_tool_use_id: null,
          };
          // The next speaker may use no native tool.
          turnList = [];
          yield {
            type: "user" as const,
            message: { role: "user" as const, content: "second" },
            session_id: "",
            parent_tool_use_id: null,
          };
        })(),
      }),
    );

    const events = await collectEvents(session.events);
    const threadRequests = readFileSync(requestsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));

    expect(findEventsByType(events, "turn.complete")).toHaveLength(2);
    // The first turn's thread carries its list; the change reopens the thread on a new app-server without it.
    expect(threadRequests).toHaveLength(2);
    expect(threadRequests[0]?.method).toBe("thread/start");
    expect(threadRequests[0]?.params.dynamicTools?.map((tool: { name: string }) => tool.name)).toEqual(["media_send"]);
    expect(["thread/start", "thread/resume"]).toContain(threadRequests[1]?.method);
    expect(threadRequests[1]?.params.dynamicTools).toBeNull();
  }, 30_000);

  it("resumes a thread when the app-server never answers thread/goal/get", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-resume-silent-goal-"));
    const command = join(cwd, "fake-codex-app-server.mjs");
    const requestsPath = join(cwd, "requests.jsonl");

    writeFileSync(
      command,
      `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const requestsPath = ${JSON.stringify(requestsPath)};
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id && message.method === "mcpServerStatus/list") { process.stdout.write(JSON.stringify({ id: message.id, result: { data: [], nextCursor: null } }) + "\\n"); return; }
  if (message.id) appendFileSync(requestsPath, JSON.stringify({ method: message.method }) + "\\n");
  if (message.id && message.method === "initialize") send({ id: message.id, result: {} });
  // thread/goal/get gets no answer on purpose: an older app-server may not implement it.
  if (message.id && message.method === "thread/resume") {
    send({ id: message.id, result: { thread: { id: "thread_prev" }, model: "gpt-5.4", modelProvider: "openai" } });
  }
  if (message.id && message.method === "turn/start") {
    send({ id: message.id, result: {} });
    send({ method: "turn/started", params: { threadId: "thread_prev", turn: { id: "turn_resume", status: "inProgress" } } });
    send({ method: "turn/completed", params: { threadId: "thread_prev", turn: { id: "turn_resume", status: "completed" } } });
  }
});
`,
    );
    chmodSync(command, 0o755);

    const provider = createCodexRuntimeProvider({ command, defaultModel: "gpt-5" });
    const events = await collectEvents(
      provider.startSession(makeStartRequest(["resume"], { cwd, resume: "thread_prev" })).events,
    );
    const methods = readFileSync(requestsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).method);

    // The probe was sent, nobody answered it, and the turn still started and completed.
    expect(methods).toContain("thread/goal/get");
    expect(methods.indexOf("turn/start")).toBeGreaterThan(methods.indexOf("thread/goal/get"));
    expect(findEventsByType(events, "turn.complete")).toHaveLength(1);
  }, 20_000);

  it("binds the turn from the turn/start response and forwards the stable client message id", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-turn-response-"));
    const command = join(cwd, "fake-codex-app-server.mjs");
    const requestsPath = join(cwd, "requests.jsonl");

    writeFileSync(
      command,
      `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const requestsPath = ${JSON.stringify(requestsPath)};
const rl = createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");

rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id && message.method === "mcpServerStatus/list") { process.stdout.write(JSON.stringify({ id: message.id, result: { data: [], nextCursor: null } }) + "\\n"); return; }
  if (message.id && message.method === "initialize") {
    send({ id: message.id, result: {} });
    return;
  }
  if (message.method === "initialized") return;
  if (message.id && message.method === "thread/start") {
    send({ id: message.id, result: { thread: { id: "thread_response" }, model: "gpt-5", modelProvider: "openai" } });
    return;
  }
  if (message.id && message.method === "turn/start") {
    appendFileSync(requestsPath, JSON.stringify(message.params) + "\\n");
    send({ id: message.id, result: { turn: { id: "turn_response", status: "inProgress", items: [] } } });
    send({
      method: "turn/completed",
      params: { threadId: "thread_response", turn: { id: "turn_response", status: "completed", items: [] } },
    });
  }
});
`,
    );
    chmodSync(command, 0o755);

    const provider = createCodexRuntimeProvider({ command, defaultModel: "gpt-5" });
    const session = provider.startSession(
      makeStartRequest([], {
        cwd,
        prompt: makeReplayPromptGenerator("run once", "ravi:delivery-1", false),
      }),
    );

    const events = await collectEvents(session.events);
    const request = JSON.parse(readFileSync(requestsPath, "utf8").trim());

    expect(request.clientUserMessageId).toBe("ravi:delivery-1");
    expect(findEventsByType(events, "turn.started")).toEqual([
      expect.objectContaining({ turn: expect.objectContaining({ id: "turn_response" }) }),
    ]);
    expect(findEventsByType(events, "turn.complete")).toEqual([
      expect.objectContaining({ providerSessionId: "thread_response" }),
    ]);
  }, 20_000);

  it("reconciles an already completed replay without submitting the prompt again", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-completed-replay-"));
    const command = join(cwd, "fake-codex-app-server.mjs");
    const requestsPath = join(cwd, "requests.jsonl");

    writeFileSync(
      command,
      `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const requestsPath = ${JSON.stringify(requestsPath)};
const rl = createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");

rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id && message.method === "mcpServerStatus/list") { process.stdout.write(JSON.stringify({ id: message.id, result: { data: [], nextCursor: null } }) + "\\n"); return; }
  if (message.id && message.method === "initialize") {
    send({ id: message.id, result: {} });
    return;
  }
  if (message.id && message.method === "thread/goal/get") {
    send({ id: message.id, result: { goal: null } });
    return;
  }
  if (message.method === "initialized") return;
  if (message.id && message.method === "thread/resume") {
    appendFileSync(requestsPath, JSON.stringify({ method: message.method, params: message.params }) + "\\n");
    send({
      id: message.id,
      result: {
        thread: {
          id: "thread_existing",
          turns: [{
            id: "turn_existing",
            status: "completed",
            items: [
              { id: "user_existing", type: "userMessage", clientId: "ravi:delivery-2", content: [{ type: "text", text: "recover me" }] },
              { id: "agent_existing", type: "agentMessage", text: "already completed" },
            ],
          }],
        },
        model: "gpt-5",
        modelProvider: "openai",
      },
    });
    return;
  }
  if (message.id && message.method === "turn/start") {
    appendFileSync(requestsPath, JSON.stringify({ method: message.method, params: message.params }) + "\\n");
  }
});
`,
    );
    chmodSync(command, 0o755);

    const provider = createCodexRuntimeProvider({ command, defaultModel: "gpt-5" });
    const session = provider.startSession(
      makeStartRequest([], {
        cwd,
        resume: "thread_existing",
        prompt: makeReplayPromptGenerator("recover me", "ravi:delivery-2"),
      }),
    );

    const events = await collectEvents(session.events);
    const requests = readFileSync(requestsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));

    expect(requests.map((request) => request.method)).toEqual(["thread/resume"]);
    expect(findEventsByType(events, "assistant.message")).toEqual([
      expect.objectContaining({ text: "already completed" }),
    ]);
    expect(findEventsByType(events, "turn.complete")).toEqual([
      expect.objectContaining({ providerSessionId: "thread_existing" }),
    ]);
  }, 20_000);

  it("reattaches to an accepted in-progress replay instead of duplicating turn/start", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-active-replay-"));
    const command = join(cwd, "fake-codex-app-server.mjs");
    const requestsPath = join(cwd, "requests.jsonl");

    writeFileSync(
      command,
      `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const requestsPath = ${JSON.stringify(requestsPath)};
const rl = createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");

rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id && message.method === "mcpServerStatus/list") { process.stdout.write(JSON.stringify({ id: message.id, result: { data: [], nextCursor: null } }) + "\\n"); return; }
  if (message.id && message.method === "initialize") {
    send({ id: message.id, result: {} });
    return;
  }
  if (message.id && message.method === "thread/goal/get") {
    send({ id: message.id, result: { goal: null } });
    return;
  }
  if (message.method === "initialized") return;
  if (message.id && message.method === "thread/resume") {
    appendFileSync(requestsPath, JSON.stringify({ method: message.method, params: message.params }) + "\\n");
    send({
      id: message.id,
      result: {
        thread: {
          id: "thread_active",
          turns: [{
            id: "turn_active",
            status: "inProgress",
            items: [{ id: "user_active", type: "userMessage", clientId: "ravi:delivery-active", content: [{ type: "text", text: "still running" }] }],
          }],
        },
        model: "gpt-5",
        modelProvider: "openai",
      },
    });
    send({ method: "item/completed", params: { threadId: "thread_active", turnId: "turn_active", item: { id: "agent_active", type: "agentMessage", text: "finished after reconnect" } } });
    send({ method: "turn/completed", params: { threadId: "thread_active", turn: { id: "turn_active", status: "completed", items: [] } } });
    return;
  }
  if (message.id && message.method === "turn/start") {
    appendFileSync(requestsPath, JSON.stringify({ method: message.method, params: message.params }) + "\\n");
  }
});
`,
    );
    chmodSync(command, 0o755);

    const provider = createCodexRuntimeProvider({ command, defaultModel: "gpt-5" });
    const session = provider.startSession(
      makeStartRequest([], {
        cwd,
        resume: "thread_active",
        prompt: makeReplayPromptGenerator("still running", "ravi:delivery-active"),
      }),
    );

    const events = await collectEvents(session.events);
    const requests = readFileSync(requestsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));

    expect(requests.map((request) => request.method)).toEqual(["thread/resume"]);
    expect(findEventsByType(events, "assistant.message")).toEqual([
      expect.objectContaining({ text: "finished after reconnect" }),
    ]);
    expect(findEventsByType(events, "turn.complete")).toEqual([
      expect.objectContaining({ providerSessionId: "thread_active" }),
    ]);
  }, 20_000);

  it("forks before an interrupted replay and preserves the prior thread history", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-interrupted-replay-"));
    const command = join(cwd, "fake-codex-app-server.mjs");
    const requestsPath = join(cwd, "requests.jsonl");

    writeFileSync(
      command,
      `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const requestsPath = ${JSON.stringify(requestsPath)};
const rl = createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");

rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id && message.method === "mcpServerStatus/list") { process.stdout.write(JSON.stringify({ id: message.id, result: { data: [], nextCursor: null } }) + "\\n"); return; }
  if (message.id && message.method === "initialize") {
    send({ id: message.id, result: {} });
    return;
  }
  if (message.id && message.method === "thread/goal/get") {
    send({ id: message.id, result: { goal: null } });
    return;
  }
  if (message.method === "initialized") return;
  if (message.id && message.method === "thread/resume") {
    appendFileSync(requestsPath, JSON.stringify({ method: message.method, params: message.params }) + "\\n");
    send({
      id: message.id,
      result: {
        thread: {
          id: "thread_source",
          turns: [{
            id: "turn_interrupted",
            status: "interrupted",
            items: [{ id: "user_interrupted", type: "userMessage", clientId: "ravi:delivery-3", content: [{ type: "text", text: "retry safely" }] }],
          }],
        },
        model: "gpt-5",
        modelProvider: "openai",
      },
    });
    return;
  }
  if (message.id && message.method === "thread/fork") {
    appendFileSync(requestsPath, JSON.stringify({ method: message.method, params: message.params }) + "\\n");
    send({ id: message.id, result: { thread: { id: "thread_recovered", turns: [] }, model: "gpt-5", modelProvider: "openai" } });
    return;
  }
  if (message.id && message.method === "turn/start") {
    appendFileSync(requestsPath, JSON.stringify({ method: message.method, params: message.params }) + "\\n");
    send({ id: message.id, result: { turn: { id: "turn_recovered", status: "inProgress", items: [] } } });
    send({ method: "turn/completed", params: { threadId: "thread_recovered", turn: { id: "turn_recovered", status: "completed", items: [] } } });
  }
});
`,
    );
    chmodSync(command, 0o755);

    const provider = createCodexRuntimeProvider({ command, defaultModel: "gpt-5" });
    const session = provider.startSession(
      makeStartRequest([], {
        cwd,
        resume: "thread_source",
        prompt: makeReplayPromptGenerator("retry safely", "ravi:delivery-3"),
      }),
    );

    const events = await collectEvents(session.events);
    const requests = readFileSync(requestsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));

    expect(requests.map((request) => request.method)).toEqual(["thread/resume", "thread/fork", "turn/start"]);
    expect(requests[1]?.params).toMatchObject({
      threadId: "thread_source",
      beforeTurnId: "turn_interrupted",
    });
    expect(requests[2]?.params).toMatchObject({
      threadId: "thread_recovered",
      clientUserMessageId: "ravi:delivery-3",
    });
    expect(findEventsByType(events, "turn.complete")).toEqual([
      expect.objectContaining({ providerSessionId: "thread_recovered" }),
    ]);
  }, 20_000);

  it("reconciles an unsafe interrupted turn without forking or resubmitting it", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-suppressed-terminal-replay-"));
    const command = join(cwd, "fake-codex-app-server.mjs");
    const requestsPath = join(cwd, "requests.jsonl");

    writeFileSync(
      command,
      `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const requestsPath = ${JSON.stringify(requestsPath)};
const rl = createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");

rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id && message.method === "mcpServerStatus/list") { process.stdout.write(JSON.stringify({ id: message.id, result: { data: [], nextCursor: null } }) + "\\n"); return; }
  if (message.id && message.method === "initialize") {
    send({ id: message.id, result: {} });
    return;
  }
  if (message.id && message.method === "thread/goal/get") {
    send({ id: message.id, result: { goal: null } });
    return;
  }
  if (message.method === "initialized") return;
  if (message.id && message.method === "thread/resume") {
    appendFileSync(requestsPath, JSON.stringify({ method: message.method, params: message.params }) + "\\n");
    send({
      id: message.id,
      result: {
        thread: {
          id: "thread_source",
          turns: [{
            id: "turn_interrupted",
            status: "interrupted",
            items: [{ id: "user_interrupted", type: "userMessage", clientId: "ravi:delivery-unsafe", content: [{ type: "text", text: "do not retry" }] }],
          }],
        },
        model: "gpt-5",
        modelProvider: "openai",
      },
    });
  }
});
`,
    );
    chmodSync(command, 0o755);

    const provider = createCodexRuntimeProvider({ command, defaultModel: "gpt-5" });
    const session = provider.startSession(
      makeStartRequest([], {
        cwd,
        resume: "thread_source",
        prompt: makeReplayPromptGenerator("do not retry", "ravi:delivery-unsafe", true, false),
      }),
    );

    const events = await collectEvents(session.events);
    const requests = readFileSync(requestsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));

    expect(requests.map((request) => request.method)).toEqual(["thread/resume"]);
    expect(findEventsByType(events, "turn.interrupted")).toHaveLength(1);
    expect(findEventsByType(events, "turn.failed")).toHaveLength(0);
    expect(findEventsByType(events, "turn.complete")).toHaveLength(0);
  }, 20_000);

  it("recovers a resumed multi-agent sub-agent thread into a fresh top-level thread", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-sub-agent-resume-"));
    const command = join(cwd, "fake-codex-app-server.mjs");
    const requestsPath = join(cwd, "requests.jsonl");

    writeFileSync(
      command,
      `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const requestsPath = ${JSON.stringify(requestsPath)};
const rl = createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");

rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id && message.method === "mcpServerStatus/list") { process.stdout.write(JSON.stringify({ id: message.id, result: { data: [], nextCursor: null } }) + "\\n"); return; }
  if (message.id && message.method === "initialize") {
    send({ id: message.id, result: {} });
    return;
  }
  if (message.id && message.method === "thread/goal/get") {
    send({ id: message.id, result: { goal: null } });
    return;
  }
  if (message.method === "initialized") return;
  if (message.id && message.method === "thread/resume") {
    appendFileSync(requestsPath, JSON.stringify({ method: message.method, params: message.params }) + "\\n");
    send({ id: message.id, result: { thread: { id: message.params.threadId }, model: "gpt-5", modelProvider: "openai" } });
    return;
  }
  if (message.id && message.method === "thread/start") {
    appendFileSync(requestsPath, JSON.stringify({ method: message.method, params: message.params }) + "\\n");
    send({ id: message.id, result: { thread: { id: "thread_top_level" }, model: "gpt-5", modelProvider: "openai" } });
    return;
  }
  if (message.id && message.method === "turn/start") {
    appendFileSync(requestsPath, JSON.stringify({ method: message.method, params: message.params }) + "\\n");
    if (message.params.threadId === "thread_sub_agent") {
      send({
        id: message.id,
        error: { code: -32600, message: "direct app-server input is not allowed for multi-agent v2 sub-agents" },
      });
      return;
    }
    send({ id: message.id, result: {} });
    send({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "thread_top_level", turn: { id: "turn_recovered", status: "inProgress" } },
    });
    send({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "thread_top_level", turn: { id: "turn_recovered", status: "completed" } },
    });
  }
});
`,
    );
    chmodSync(command, 0o755);

    const provider = createCodexRuntimeProvider({ command, defaultModel: "gpt-5" });
    const session = provider.startSession(
      makeStartRequest(["recover"], {
        cwd,
        resume: "thread_sub_agent",
      }),
    );

    const events = await collectEvents(session.events);
    const requests = readFileSync(requestsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));

    expect(requests.map((request) => request.method)).toEqual([
      "thread/resume",
      "turn/start",
      "thread/start",
      "turn/start",
    ]);
    expect(requests[1]?.params.threadId).toBe("thread_sub_agent");
    expect(requests[3]?.params.threadId).toBe("thread_top_level");
    expect(findEventsByType(events, "turn.complete")).toEqual([
      expect.objectContaining({ providerSessionId: "thread_top_level" }),
    ]);
    expect(
      findEventsByType(events, "provider.raw").some(
        (event) => (event.rawEvent as { type?: string })?.type === "thread.resume_recovered",
      ),
    ).toBe(true);
  }, 20_000);

  it("switches the thread's model per turn through turn/start", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-turn-model-"));
    const command = join(cwd, "fake-codex-app-server.mjs");
    const requestsPath = join(cwd, "requests.jsonl");

    writeFileSync(
      command,
      `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const requestsPath = ${JSON.stringify(requestsPath)};
const rl = createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
let turns = 0;

rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id && message.method === "mcpServerStatus/list") { process.stdout.write(JSON.stringify({ id: message.id, result: { data: [], nextCursor: null } }) + "\\n"); return; }
  if (message.id && message.method === "initialize") {
    send({ id: message.id, result: {} });
    return;
  }
  if (message.method === "initialized") return;
  if (message.id && message.method === "thread/start") {
    appendFileSync(requestsPath, JSON.stringify({ method: message.method, params: message.params }) + "\\n");
    send({ id: message.id, result: { thread: { id: "thread_models" }, model: message.params.model, modelProvider: "openai" } });
    return;
  }
  if (message.id && message.method === "turn/start") {
    appendFileSync(requestsPath, JSON.stringify({ method: message.method, params: message.params }) + "\\n");
    turns += 1;
    const turn = { id: "turn_" + turns, status: "inProgress" };
    send({ id: message.id, result: { turn } });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "thread_models", turn } });
    send({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "thread_models", turn: { id: turn.id, status: "completed" } },
    });
  }
});
`,
    );
    chmodSync(command, 0o755);

    const turn = (text: string, model: string): RuntimePromptMessage => ({
      type: "user",
      message: { role: "user", content: text },
      session_id: "",
      parent_tool_use_id: null,
      runtimeOptions: { model },
    });
    const provider = createCodexRuntimeProvider({ command, defaultModel: "gpt-5" });
    const session = provider.startSession(
      makeStartRequest([], {
        cwd,
        model: "gpt-5.5",
        prompt: (async function* () {
          yield turn("agent turn", "gpt-5.5");
          yield turn("task turn", "gpt-5.4-mini");
          yield turn("task turn again", "gpt-5.4-mini");
          yield turn("back to agent", "gpt-5.5");
        })(),
      }),
    );

    const events = await collectEvents(session.events);
    const requests = readFileSync(requestsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));

    expect(requests.map((request) => request.method)).toEqual([
      "thread/start",
      "turn/start",
      "turn/start",
      "turn/start",
      "turn/start",
    ]);
    // Usage is reported against the model each turn ran on.
    expect(findEventsByType(events, "turn.complete").map((event) => event.execution?.model)).toEqual([
      "gpt-5.5",
      "gpt-5.4-mini",
      "gpt-5.4-mini",
      "gpt-5.5",
    ]);
    expect(requests[0]?.params.model).toBe("gpt-5.5");
    expect(requests.slice(1).map((request) => request.params.model)).toEqual([null, "gpt-5.4-mini", null, "gpt-5.5"]);
  }, 20_000);

  /** How the fake app-server answers `experimentalFeature/list`, and which turns (1-based, across respawns) fail. */
  type SandboxServerOptions = {
    features?:
      | "reviewed"
      | "unknown"
      | "empty"
      | "error"
      | "paged"
      | "endless"
      | "nameless"
      | "nolist"
      | "badcursor"
      | "emptycursor"
      | "emptycursor";
    failTurns?: number[];
    interruptTurns?: number[];
    /** `thread/fork` calls (1-based) the app-server rejects: no thread exists for that turn. */
    failForks?: number[];
    /** `thread/start` calls (1-based) the app-server rejects. */
    failStarts?: number[];
    /** App-server processes (1-based, across respawns) whose `initialize` fails, before any thread request. */
    failInitialize?: number[];
    /** `turn/start` calls (1-based) the app-server rejects after the turn's thread opened. */
    rejectTurnStarts?: number[];
    /** `thread_source` holds an interrupted turn of the first prompt's delivery, which a replay forks around. */
    replaySource?: boolean;
    /** `thread_sub_agent` refuses direct input: the turn recovers into a fresh top-level thread. */
    subAgent?: boolean;
  };
  const writeSandboxRecordingServer = (
    cwd: string,
    requestsPath: string,
    options: SandboxServerOptions = {},
  ): string => {
    const command = join(cwd, "fake-codex-app-server.mjs");
    writeFileSync(
      command,
      `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const requestsPath = ${JSON.stringify(requestsPath)};
const options = ${JSON.stringify(options)};
const reviewed = ${REVIEWED_CODEX_FEATURES_JSON};
const unknown = [{ name: "brand_new_agent_tool" }];
const recorded = (method) => readFileSync(requestsPath, "utf8").split("\\n").filter((line) => line.includes('"' + method + '"')).length;
const rl = createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
let turns = 0;
let thread = "";

rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id && message.method === "mcpServerStatus/list") { process.stdout.write(JSON.stringify({ id: message.id, result: { data: [], nextCursor: null } }) + "\\n"); return; }
  if (message.id && message.method === "experimentalFeature/list") {
    appendFileSync(requestsPath, JSON.stringify({ method: message.method, params: message.params }) + "\\n");
    const mode = options.features ?? "reviewed";
    if (mode === "error") { send({ id: message.id, error: { code: -32601, message: "method not found" } }); return; }
    if (mode === "empty") { send({ id: message.id, result: { data: [], nextCursor: null } }); return; }
    if (mode === "unknown") { send({ id: message.id, result: { data: [...reviewed, ...unknown], nextCursor: null } }); return; }
    if (mode === "nameless") { send({ id: message.id, result: { data: [...reviewed, { enabled: true }], nextCursor: null } }); return; }
    if (mode === "nolist") { send({ id: message.id, result: { nextCursor: null } }); return; }
    if (mode === "badcursor") { send({ id: message.id, result: { data: reviewed, nextCursor: 2 } }); return; }
    if (mode === "emptycursor") { send({ id: message.id, result: { data: reviewed, nextCursor: "" } }); return; }
    if (mode === "endless") { send({ id: message.id, result: { data: reviewed, nextCursor: "page_" + recorded("experimentalFeature/list") } }); return; }
    if (mode === "paged") {
      send({ id: message.id, result: message.params.cursor ? { data: unknown, nextCursor: null } : { data: reviewed, nextCursor: "page_2" } });
      return;
    }
    send({ id: message.id, result: { data: reviewed, nextCursor: null } });
    return;
  }
  if (message.id && message.method === "thread/fork") {
    appendFileSync(requestsPath, JSON.stringify({ method: message.method, params: message.params }) + "\\n");
    if ((options.failForks ?? []).includes(recorded("thread/fork"))) {
      send({ id: message.id, error: { code: -32000, message: "fork unavailable" } });
      return;
    }
    thread = options.replaySource && message.params.threadId === "thread_source" ? "thread_recovered" : "fork_" + recorded("thread/fork");
    send({ id: message.id, result: { thread: { id: thread, turns: [] }, model: "gpt-5", modelProvider: "openai" } });
    return;
  }
  if (message.id && message.method === "initialize") {
    appendFileSync(requestsPath + ".init", "x\\n");
    const spawned = readFileSync(requestsPath + ".init", "utf8").split("\\n").filter(Boolean).length;
    if ((options.failInitialize ?? []).includes(spawned)) {
      send({ id: message.id, error: { code: -32000, message: "initialize failed" } });
      return;
    }
    send({ id: message.id, result: {} });
    return;
  }
  if (message.method === "initialized") return;
  if (message.id && message.method === "thread/goal/get") { send({ id: message.id, result: { goal: null } }); return; }
  if (message.id && (message.method === "thread/start" || message.method === "thread/resume")) {
    appendFileSync(requestsPath, JSON.stringify({ method: message.method, params: message.params }) + "\\n");
    // Numbered across app-server respawns (each respawn is a new process): count the starts already recorded.
    const starts = readFileSync(requestsPath, "utf8").split("\\n").filter((line) => line.includes('"thread/start"')).length;
    if (message.method === "thread/start" && (options.failStarts ?? []).includes(starts)) {
      send({ id: message.id, error: { code: -32000, message: "thread unavailable" } });
      return;
    }
    thread = message.params.threadId ?? "thread_" + starts;
    const history = options.replaySource && thread === "thread_source"
      ? [{ id: "turn_interrupted", status: "interrupted", items: [{ id: "user_interrupted", type: "userMessage", clientId: "ravi:delivery-3", content: [{ type: "text", text: "retry safely" }] }] }]
      : [];
    send({ id: message.id, result: { thread: { id: thread, turns: history }, model: message.params.model, modelProvider: "openai" } });
    return;
  }
  if (message.id && message.method === "turn/start") {
    appendFileSync(requestsPath, JSON.stringify({ method: message.method, params: message.params }) + "\\n");
    if (options.subAgent && message.params.threadId === "thread_sub_agent") {
      send({ id: message.id, error: { code: -32600, message: "direct app-server input is not allowed for multi-agent v2 sub-agents" } });
      return;
    }
    if ((options.rejectTurnStarts ?? []).includes(recorded("turn/start"))) {
      send({ id: message.id, error: { code: -32000, message: "turn rejected" } });
      return;
    }
    thread = message.params.threadId ?? thread;
    turns += 1;
    const turn = { id: "turn_" + turns, status: "inProgress" };
    send({ id: message.id, result: { turn } });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: thread, turn } });
    const failed = (options.failTurns ?? []).includes(recorded("turn/start"));
    const interrupted = (options.interruptTurns ?? []).includes(recorded("turn/start"));
    send({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: {
        threadId: thread,
        turn: failed
          ? { id: turn.id, status: "failed", error: { message: "provider overloaded" } }
          : interrupted
            ? { id: turn.id, status: "interrupted" }
            : { id: turn.id, status: "completed" },
      },
    });
  }
});
`,
    );
    chmodSync(command, 0o755);
    return command;
  };

  let lastSandboxEvents: RuntimeEvent[] = [];
  let lastSandboxError: unknown;
  const runSandboxTurns = async (
    heldPerTurn: boolean[],
    agentId?: string,
    options: SandboxServerOptions & { forkFrom?: string; resume?: string } = {},
  ) => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-turn-sandbox-"));
    const requestsPath = join(cwd, "requests.jsonl");
    writeFileSync(requestsPath, "");
    const command = writeSandboxRecordingServer(cwd, requestsPath, options);
    // The daemon refreshes this env object before each turn (runtime-request-context).
    const env: Record<string, string> = { PATH: process.env.PATH ?? "", RAVI_CODEX_TRANSPORT: "stdio" };
    const provider = createCodexRuntimeProvider({ command, defaultModel: "gpt-5" });
    const session = provider.startSession(
      makeStartRequest([], {
        cwd,
        env,
        ...(agentId ? { agentId } : {}),
        ...(options.forkFrom ? { resume: options.forkFrom, forkSession: true } : {}),
        ...(options.resume ? { resume: options.resume } : {}),
        prompt: (async function* () {
          for (const [index, held] of heldPerTurn.entries()) {
            if (held) env.RAVI_TURN_HELD_BELOW_AGENT = "1";
            else delete env.RAVI_TURN_HELD_BELOW_AGENT;
            // With a replay source, the first prompt is the redelivery of the turn `thread_source` holds interrupted.
            const replay = options.replaySource && index === 0;
            yield {
              type: "user",
              message: { role: "user", content: replay ? "retry safely" : `turn ${index}` },
              session_id: "",
              parent_tool_use_id: null,
              ...(replay ? { clientMessageId: "ravi:delivery-3", replay: true } : {}),
            } satisfies RuntimePromptMessage;
          }
        })(),
      }),
    );
    lastSandboxError = undefined;
    try {
      lastSandboxEvents = await collectEvents(session.events);
    } catch (error) {
      lastSandboxError = error;
    }
    return readFileSync(requestsPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  };

  it("runs a turn of a person held below the agent in the read-only sandbox, per turn", async () => {
    const requests = await runSandboxTurns([false, true, false]);
    // The confined turn reads the running Codex's features before opening its thread (and refuses unreviewed ones).
    expect(requests.map((request) => request.method)).toEqual([
      "thread/start",
      "turn/start",
      "experimentalFeature/list",
      "thread/start",
      "turn/start",
      "thread/resume",
      "turn/start",
    ]);
    const turnStarts = requests.filter((request) => request.method === "turn/start");
    const threadOpens = requests.filter((request) => request.method.startsWith("thread/"));
    expect(turnStarts.map((request) => request.params.threadId)).toEqual(["thread_1", "thread_2", "thread_1"]);

    // Sent on every turn: an app-server override sticks to later turns.
    expect(turnStarts.map((request) => request.params.sandboxPolicy)).toEqual([
      { type: "dangerFullAccess" },
      { type: "readOnly" },
      { type: "dangerFullAccess" },
    ]);
    // A confined turn never reopens a thread (Codex keeps the native tools of the config a thread was opened with):
    // it starts a fresh one. The next turn of other power goes back to the thread opened without the mark, never the
    // confined one.
    expect(
      threadOpens.map((request) => [request.method, request.params.sandbox, request.params.threadId ?? null]),
    ).toEqual([
      ["thread/start", "danger-full-access", null],
      ["thread/start", "read-only", null],
      ["thread/resume", "danger-full-access", "thread_1"],
    ]);
    // web_search and view_image run outside the sandbox: off for the held turn only.
    expect(
      threadOpens.map((request) => [
        request.params.config?.web_search ?? null,
        request.params.config?.["tools.view_image"] ?? null,
      ]),
    ).toEqual([
      [null, null],
      ["disabled", false],
      [null, null],
    ]);
  }, 20_000);

  it("switches view_image off for a confined person even in the agent's own sandbox", async () => {
    // The default agent keeps contact turns in its own sandbox: only the confined switch closes view_image.
    const requests = await runSandboxTurns([false, true], "main");
    const threadOpens = requests.filter((request) => request.method.startsWith("thread/"));
    const turnStarts = requests.filter((request) => request.method === "turn/start");
    expect(threadOpens.map((request) => request.params.sandbox)).toEqual(["danger-full-access", "danger-full-access"]);
    expect(threadOpens.map((request) => request.params.config?.["tools.view_image"] ?? null)).toEqual([null, false]);
    // Native features that outlive the turn (goals, subagents...) are off for the confined person.
    for (const feature of ["multi_agent", "goals"]) {
      expect(threadOpens.map((request) => request.params.config?.[`features.${feature}`] ?? null)).toEqual([
        null,
        false,
      ]);
    }
    // In the agent's own sandbox every apply_patch and command of the confined turn asks the host first.
    expect(threadOpens.map((request) => request.params.approvalPolicy)).toEqual(["never", "untrusted"]);
    expect(turnStarts.map((request) => request.params.approvalPolicy)).toEqual(["never", "untrusted"]);
  }, 20_000);

  it("never keeps a confined turn's thread as the session's thread to resume", async () => {
    await runSandboxTurns([false, true]);
    const completed = lastSandboxEvents.filter((event) => event.type === "turn.complete");
    // The confined turn ran on its own thread, but the session keeps resuming the one opened without the mark.
    expect(completed.map((event) => (event as { providerSessionId?: string }).providerSessionId)).toEqual([
      "thread_1",
      "thread_1",
    ]);
    expect(
      completed.map((event) => (event as { metadata?: { thread?: { id?: string } } }).metadata?.thread?.id),
    ).toEqual(["thread_1", "thread_2"]);
  }, 20_000);

  for (const [features, expected] of [
    ["unknown", "brand_new_agent_tool"],
    ["paged", "brand_new_agent_tool"],
    ["empty", "não foi possível ler"],
    ["error", "não foi possível ler"],
    // Still unfinished after the last page the check reads: an incomplete list is one that could not be read.
    ["endless", "não foi possível ler"],
    // A page mixing reviewed features with an item without a name, a page without its list, a cursor not text.
    ["nameless", "não foi possível ler"],
    ["nolist", "não foi possível ler"],
    ["badcursor", "não foi possível ler"],
    // Only an absent cursor ends the list: an empty one does not confirm the end.
    ["emptycursor", "não foi possível ler"],
  ] as const) {
    it(`refuses a confined turn on a Codex whose features are not all reviewed (${features}), before any thread opens`, async () => {
      const requests = await runSandboxTurns([true], "main", { features });
      const failure = String((lastSandboxError as Error | undefined)?.message ?? "");
      expect(failure).toStartWith("Permissão negada");
      expect(failure).toContain(expected);
      // The turn is refused before any thread opens for it.
      expect(
        requests.filter((request) => request.method.startsWith("thread/") || request.method === "turn/start"),
      ).toEqual([]);
      const listed = requests.filter((request) => request.method === "experimentalFeature/list");
      if (features === "paged") expect(listed).toHaveLength(2);
      if (features === "endless") expect(listed).toHaveLength(50);
    }, 30_000);
  }

  it("a confined turn never forks; the fork waits for the next turn of other power", async () => {
    const requests = await runSandboxTurns([true, false], "main", { forkFrom: "parent_thread" });
    const opened = requests.filter((request) => request.method.startsWith("thread/"));
    expect(opened.map((request) => [request.method, request.params.threadId ?? null])).toEqual([
      ["thread/start", null],
      ["thread/fork", "parent_thread"],
    ]);
    // The forked session gets a thread of its own, never the parent's. While the fork waits, the confined turn
    // reports no thread at all: the host persists what a terminal reports, and a parent's id stored as the session's
    // would make the next stream resume the parent's thread instead of forking (runtime-session-continuity).
    const completed = lastSandboxEvents.filter((event) => event.type === "turn.complete") as Array<{
      providerSessionId?: string;
      session?: unknown;
    }>;
    expect(completed[0]?.providerSessionId).toBeUndefined();
    expect(completed[0]?.session).toBeUndefined();
    expect(completed[1]?.providerSessionId).toBe("fork_1");
  }, 30_000);

  it("a forked session's confined turns, completed or failed, never report the parent's thread as the session's", async () => {
    await runSandboxTurns([true, true], "main", { forkFrom: "parent_thread", failTurns: [2] });
    const terminals = lastSandboxEvents.filter(
      (event) => event.type === "turn.complete" || event.type === "turn.failed",
    ) as Array<{ type: string; providerSessionId?: string; session?: unknown }>;
    expect(terminals.map((event) => [event.type, event.providerSessionId ?? null, event.session ?? null])).toEqual([
      ["turn.complete", null, null],
      ["turn.failed", null, null],
    ]);
  }, 30_000);

  it("a turn of other power after a confined one goes back to the last unmarked thread, even an interrupted one's", async () => {
    // The unmarked first turn opens thread_1 and is interrupted (no terminal names its thread); the confined turn
    // opens its own; the next unmarked turn resumes thread_1, never the confined thread nor a new one.
    const requests = await runSandboxTurns([false, true, false], "main", { interruptTurns: [1] });
    expect(lastSandboxEvents.filter((event) => event.type === "turn.interrupted")).toHaveLength(1);
    const opened = requests.filter((request) => request.method.startsWith("thread/"));
    expect(opened.map((request) => [request.method, request.params.threadId ?? null])).toEqual([
      ["thread/start", null],
      ["thread/start", null],
      ["thread/resume", "thread_1"],
    ]);
  }, 30_000);

  it("after an interrupted turn of other power, a confined turn's terminal reports that turn's thread to the host", async () => {
    // The host stores what a terminal reports (host-event-loop): the interrupted turn's thread is the session's own.
    await runSandboxTurns([false, true], "main", { interruptTurns: [1] });
    const terminals = lastSandboxEvents.filter(
      (event) => event.type === "turn.interrupted" || event.type === "turn.complete",
    ) as Array<{ type: string; providerSessionId?: string; metadata?: { thread?: { id?: string } } }>;
    expect(terminals.map((event) => [event.type, event.providerSessionId ?? null, event.metadata?.thread?.id])).toEqual(
      [
        ["turn.interrupted", null, "thread_1"],
        ["turn.complete", "thread_1", "thread_2"],
      ],
    );
  }, 30_000);

  it("a forked session's fork, once named by an interrupted turn, is what later terminals report and resume", async () => {
    // The fork's origin and the session's own thread are apart: after the interrupted first turn forks, neither the
    // confined terminal nor the next turn of other power goes back to the parent's thread.
    const requests = await runSandboxTurns([false, true, false], "main", {
      forkFrom: "parent_thread",
      interruptTurns: [1],
    });
    const opened = requests.filter((request) => request.method.startsWith("thread/"));
    expect(opened.map((request) => [request.method, request.params.threadId ?? null])).toEqual([
      ["thread/fork", "parent_thread"],
      ["thread/start", null],
      ["thread/resume", "fork_1"],
    ]);
    const completed = lastSandboxEvents.filter((event) => event.type === "turn.complete") as Array<{
      providerSessionId?: string;
    }>;
    expect(completed.map((event) => event.providerSessionId)).toEqual(["fork_1", "fork_1"]);
  }, 30_000);

  it("a forked session's terminals, completed or failed, report its fork", async () => {
    await runSandboxTurns([false, true], "main", { forkFrom: "parent_thread", failTurns: [2] });
    const terminals = lastSandboxEvents.filter(
      (event) => event.type === "turn.complete" || event.type === "turn.failed",
    ) as Array<{ type: string; providerSessionId?: string }>;
    expect(terminals.map((event) => [event.type, event.providerSessionId ?? null])).toEqual([
      ["turn.complete", "fork_1"],
      ["turn.failed", "fork_1"],
    ]);
  }, 30_000);

  it("a fork that fails before any thread exists stays pending: the next turn forks again, never resumes the parent", async () => {
    const requests = await runSandboxTurns([false, false], "main", { forkFrom: "parent_thread", failForks: [1] });
    const opened = requests.filter((request) => request.method.startsWith("thread/"));
    expect(opened.map((request) => [request.method, request.params.threadId ?? null])).toEqual([
      ["thread/fork", "parent_thread"],
      ["thread/fork", "parent_thread"],
    ]);
    const reported = lastSandboxEvents
      .filter((event) => event.type === "turn.complete" || event.type === "turn.failed")
      .map((event) => (event as { providerSessionId?: string }).providerSessionId ?? null);
    expect(reported).not.toContain("parent_thread");
    expect(reported.at(-1)).toBe("fork_2");
  }, 30_000);

  /** Each terminal's reported thread (`null` when none), in order. */
  const reportedThreads = () =>
    lastSandboxEvents
      .filter((event) => event.type === "turn.complete" || event.type === "turn.failed")
      .map((event) => [event.type, (event as { providerSessionId?: string }).providerSessionId ?? null]);
  const openedThreads = (requests: Array<{ method: string; params: Record<string, unknown> }>) =>
    requests
      .filter((request) => request.method.startsWith("thread/"))
      .map((request) => [request.method, (request.params.threadId as string | undefined) ?? null]);

  // A fork failing at each point of its life: the failure never names a thread this turn did not open, the fork stays
  // pending until one is named, and every later terminal and resume uses the one identity the session confirmed.
  it("a fork that fails after a confined turn names no thread: never the confined one, and the fork stays pending", async () => {
    const requests = await runSandboxTurns([true, false, false], "main", { forkFrom: "parent_thread", failForks: [1] });
    expect(openedThreads(requests)).toEqual([
      ["thread/start", null],
      ["thread/fork", "parent_thread"],
      ["thread/fork", "parent_thread"],
    ]);
    expect(reportedThreads()).toEqual([
      ["turn.complete", null],
      ["turn.failed", null],
      ["turn.complete", "fork_2"],
    ]);
  }, 30_000);

  it("a turn of other power that fails before its thread request names no thread: never the confined one", async () => {
    // The app-server of the third turn fails `initialize`: the transport still holds the confined turn's thread.
    const requests = await runSandboxTurns([false, true, false, false], "main", { failInitialize: [3] });
    expect(reportedThreads()).toEqual([
      ["turn.complete", "thread_1"],
      ["turn.complete", "thread_1"],
      ["turn.failed", "thread_1"],
      ["turn.complete", "thread_1"],
    ]);
    expect(openedThreads(requests).at(-1)).toEqual(["thread/resume", "thread_1"]);
    // The failed attempt's event names no thread; the session's own identity (thread_1) is reported apart from it.
    const failedRaw = lastSandboxEvents
      .filter((event) => event.type === "provider.raw")
      .map((event) => event.rawEvent as { type?: string; thread_id?: string })
      .filter((raw) => raw.type === "turn.failed");
    expect(failedRaw.map((raw) => raw.thread_id ?? null)).toEqual([null]);
  }, 30_000);

  it("a pending fork survives a failure before its thread request: the event names no thread and the fork stays", async () => {
    // A confined turn first (its thread stays in the transport), then a turn of other power whose app-server fails
    // `initialize`: that failure confirms nothing, so the fork is still pending for the next turn.
    const requests = await runSandboxTurns([true, false, false], "main", {
      forkFrom: "parent_thread",
      failInitialize: [2],
    });
    const failedRaw = lastSandboxEvents
      .filter((event) => event.type === "provider.raw")
      .map((event) => event.rawEvent as { type?: string; thread_id?: string })
      .filter((raw) => raw.type === "turn.failed");
    // The event: the failed attempt opened no thread, so it names none.
    expect(failedRaw).toHaveLength(1);
    expect(failedRaw[0]?.thread_id).toBeUndefined();
    // The session's resumable identity: none yet (the fork is pending), never the confined thread.
    expect(reportedThreads()).toEqual([
      ["turn.complete", null],
      ["turn.failed", null],
      ["turn.complete", "fork_1"],
    ]);
    // The fork: still pending, so the next turn of other power forks the parent, never resumes anything else.
    expect(openedThreads(requests)).toEqual([
      ["thread/start", null],
      ["thread/fork", "parent_thread"],
    ]);
  }, 30_000);

  it("a fork named and then refused its turn is the session's own: the confined turn reports it, the next resumes it", async () => {
    const requests = await runSandboxTurns([false, true, false], "main", {
      forkFrom: "parent_thread",
      rejectTurnStarts: [1],
    });
    expect(openedThreads(requests)).toEqual([
      ["thread/fork", "parent_thread"],
      ["thread/start", null],
      ["thread/resume", "fork_1"],
    ]);
    expect(reportedThreads()).toEqual([
      ["turn.failed", "fork_1"],
      ["turn.complete", "fork_1"],
      ["turn.complete", "fork_1"],
    ]);
  }, 30_000);

  it("after a replay forks around an interrupted turn, the next turn of other power resumes the recovered thread", async () => {
    // The recovered thread excludes the interrupted turn: going back to its source would bring that turn back.
    const requests = await runSandboxTurns([false, true, false], "main", {
      resume: "thread_source",
      replaySource: true,
    });
    expect(openedThreads(requests)).toEqual([
      ["thread/resume", "thread_source"],
      ["thread/fork", "thread_source"],
      ["thread/start", null],
      ["thread/resume", "thread_recovered"],
    ]);
    expect(reportedThreads()).toEqual([
      ["turn.complete", "thread_recovered"],
      ["turn.complete", "thread_recovered"],
      ["turn.complete", "thread_recovered"],
    ]);
  }, 30_000);

  it("a replay whose fork fails keeps the session's thread: no terminal reports another", async () => {
    const requests = await runSandboxTurns([false, true, false], "main", {
      resume: "thread_source",
      replaySource: true,
      failForks: [1],
    });
    expect(openedThreads(requests).slice(0, 2)).toEqual([
      ["thread/resume", "thread_source"],
      ["thread/fork", "thread_source"],
    ]);
    expect(openedThreads(requests).at(-1)).toEqual(["thread/resume", "thread_source"]);
    expect(reportedThreads()).toEqual([
      ["turn.failed", "thread_source"],
      ["turn.complete", "thread_source"],
      ["turn.complete", "thread_source"],
    ]);
  }, 30_000);

  it("after a sub-agent thread recovers into a top-level one, the next turn of other power resumes the top-level thread", async () => {
    const requests = await runSandboxTurns([false, true, false], "main", {
      resume: "thread_sub_agent",
      subAgent: true,
    });
    expect(openedThreads(requests)).toEqual([
      ["thread/resume", "thread_sub_agent"],
      ["thread/start", null],
      ["thread/start", null],
      ["thread/resume", "thread_1"],
    ]);
    expect(reportedThreads()).toEqual([
      ["turn.complete", "thread_1"],
      ["turn.complete", "thread_1"],
      ["turn.complete", "thread_1"],
    ]);
  }, 30_000);

  it("a sub-agent recovery that fails reports only the thread the session already had", async () => {
    const requests = await runSandboxTurns([true, false, false], "main", {
      resume: "thread_sub_agent",
      subAgent: true,
      failStarts: [2],
    });
    expect(openedThreads(requests).slice(0, 3)).toEqual([
      ["thread/start", null],
      ["thread/resume", "thread_sub_agent"],
      ["thread/start", null],
    ]);
    const reported = reportedThreads();
    expect(reported.slice(0, 2)).toEqual([
      ["turn.complete", "thread_sub_agent"],
      ["turn.failed", "thread_sub_agent"],
    ]);
    // The confined turn's thread is never reported nor resumed.
    expect(reported.map(([, thread]) => thread)).not.toContain("thread_1");
    expect(openedThreads(requests)).not.toContainEqual(["thread/resume", "thread_1"]);
  }, 30_000);

  it("a confined turn that fails is not kept as the session's thread either", async () => {
    const requests = await runSandboxTurns([false, true, false], "main", { failTurns: [2] });
    const failed = lastSandboxEvents.filter((event) => event.type === "turn.failed");
    expect(failed.map((event) => (event as { providerSessionId?: string }).providerSessionId)).toEqual(["thread_1"]);
    const resumed = requests.filter((request) => request.method === "thread/resume");
    expect(resumed.map((request) => request.params.threadId)).toEqual(["thread_1"]);
  }, 30_000);

  it("opens the thread read-only when its first turn is held below the agent", async () => {
    // The first request is the confined turn's check of the running Codex's features.
    const [featureCheck, ...requests] = await runSandboxTurns([true]);
    expect(featureCheck?.method).toBe("experimentalFeature/list");

    expect(requests[0]?.params.sandbox).toBe("read-only");
    expect(requests[0]?.params.config).toMatchObject({
      web_search: "disabled",
      "tools.web_search": false,
      "tools.view_image": false,
    });
    expect(requests[1]?.params.sandboxPolicy).toEqual({ type: "readOnly" });
    expect(requests[0]?.params.approvalPolicy).toBe("never");
    expect(requests[1]?.params.approvalPolicy).toBe("never");
  }, 20_000);

  it("keeps multi-agent child notifications from replacing the top-level thread", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-sub-agent-notifications-"));
    const command = join(cwd, "fake-codex-app-server.mjs");
    const requestsPath = join(cwd, "requests.jsonl");

    writeFileSync(
      command,
      `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const requestsPath = ${JSON.stringify(requestsPath)};
const rl = createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
let threadStartCount = 0;
let acceptedTurnCount = 0;

rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id && message.method === "mcpServerStatus/list") { process.stdout.write(JSON.stringify({ id: message.id, result: { data: [], nextCursor: null } }) + "\\n"); return; }
  if (message.id && message.method === "initialize") {
    send({ id: message.id, result: {} });
    return;
  }
  if (message.method === "initialized") return;
  if (message.id && message.method === "thread/start") {
    threadStartCount += 1;
    const threadId = threadStartCount === 1 ? "thread_main" : "thread_recovered";
    appendFileSync(requestsPath, JSON.stringify({ method: message.method, params: message.params }) + "\\n");
    send({ id: message.id, result: { thread: { id: threadId }, model: "gpt-5", modelProvider: "openai" } });
    return;
  }
  if (message.id && message.method === "turn/start") {
    appendFileSync(requestsPath, JSON.stringify({ method: message.method, params: message.params }) + "\\n");
    if (message.params.threadId === "thread_child") {
      send({
        id: message.id,
        error: { code: -32600, message: "direct app-server input is not allowed for multi-agent v2 sub-agents" },
      });
      return;
    }

    acceptedTurnCount += 1;
    const threadId = message.params.threadId;
    const turnId = \`turn_\${acceptedTurnCount}\`;
    send({ id: message.id, result: {} });
    send({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId, turn: { id: turnId, status: "inProgress" } },
    });

    if (acceptedTurnCount === 1) {
      send({
        jsonrpc: "2.0",
        method: "thread/started",
        params: { thread: { id: "thread_child", title: "Explorer" } },
      });
      send({
        jsonrpc: "2.0",
        method: "turn/started",
        params: { threadId: "thread_child", turn: { id: "turn_child", status: "inProgress" } },
      });
      send({
        jsonrpc: "2.0",
        method: "thread/tokenUsage/updated",
        params: {
          threadId: "thread_child",
          turnId: "turn_child",
          tokenUsage: { last: { inputTokens: 999, cachedInputTokens: 999, outputTokens: 999 } },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "item/agentMessage/delta",
        params: { threadId: "thread_child", turnId: "turn_child", itemId: "message_child", delta: "child" },
      });
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId: "thread_child",
          turnId: "turn_child",
          item: { id: "message_child", type: "agentMessage", text: "child", status: "completed" },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { threadId: "thread_child", turn: { id: "turn_child", status: "completed" } },
      });
    }

    send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId,
        turnId,
        item: {
          id: \`message_\${acceptedTurnCount}\`,
          type: "agentMessage",
          text: \`root_\${acceptedTurnCount}\`,
          status: "completed",
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "thread/tokenUsage/updated",
      params: {
        threadId,
        turnId,
        tokenUsage: { last: { inputTokens: acceptedTurnCount, cachedInputTokens: 0, outputTokens: 1 } },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId, turn: { id: turnId, status: "completed" } },
    });
  }
});
`,
    );
    chmodSync(command, 0o755);

    const provider = createCodexRuntimeProvider({ command, defaultModel: "gpt-5" });
    const session = provider.startSession(makeStartRequest(["first", "second"], { cwd }));

    const events = await collectEvents(session.events);
    const requests = readFileSync(requestsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const turnStarts = requests.filter((request) => request.method === "turn/start");
    const completions = findEventsByType(events, "turn.complete");
    const assistantMessages = findEventsByType(events, "assistant.message");

    expect(requests.filter((request) => request.method === "thread/start")).toHaveLength(1);
    expect(turnStarts.map((request) => request.params.threadId)).toEqual(["thread_main", "thread_main"]);
    expect(completions.map((event) => event.providerSessionId)).toEqual(["thread_main", "thread_main"]);
    expect(assistantMessages.map((event) => event.text)).toEqual(["root_1", "root_2"]);
    expect(completions[0]?.usage.inputTokens).toBe(1);
    expect(
      findEventsByType(events, "provider.raw").some(
        (event) => (event.rawEvent as { type?: string })?.type === "thread.resume_recovered",
      ),
    ).toBe(false);
  }, 20_000);

  it("forks an app-server thread before the first turn when forkSession is requested", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-fork-appserver-"));
    const command = join(cwd, "fake-codex-app-server.mjs");
    const requestsPath = join(cwd, "requests.jsonl");

    writeFileSync(
      command,
      `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const requestsPath = ${JSON.stringify(requestsPath)};
const rl = createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");

rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id && message.method === "mcpServerStatus/list") { process.stdout.write(JSON.stringify({ id: message.id, result: { data: [], nextCursor: null } }) + "\\n"); return; }
  if (message.id && message.method === "initialize") {
    send({ id: message.id, result: {} });
    return;
  }
  if (message.id && message.method === "thread/goal/get") {
    send({ id: message.id, result: { goal: null } });
    return;
  }
  if (message.method === "initialized") return;
  if (message.id && ["thread/fork", "thread/resume", "thread/start", "turn/start"].includes(message.method)) {
    appendFileSync(requestsPath, JSON.stringify({ method: message.method, params: message.params }) + "\\n");
  }
  if (message.id && message.method === "thread/fork") {
    send({ id: message.id, result: { thread: { id: "thread_child" }, model: "gpt-5", modelProvider: "openai" } });
    return;
  }
  if (message.id && message.method === "turn/start") {
    send({ id: message.id, result: {} });
    send({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: message.params.threadId, turn: { id: "turn_child", status: "inProgress" } },
    });
    send({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: message.params.threadId, turn: { id: "turn_child", status: "completed" } },
    });
  }
});
`,
    );
    chmodSync(command, 0o755);

    const provider = createCodexRuntimeProvider({ command, defaultModel: "gpt-5" });
    const session = provider.startSession(
      makeStartRequest(["child turn"], {
        cwd,
        resume: "thread_parent",
        forkSession: true,
      }),
    );

    const events = await collectEvents(session.events);
    const requests = readFileSync(requestsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));

    expect(requests.map((request) => request.method)).toEqual(["thread/fork", "turn/start"]);
    expect(requests[0]?.params).toMatchObject({
      threadId: "thread_parent",
      cwd,
      persistExtendedHistory: true,
    });
    expect(requests[1]?.params.threadId).toBe("thread_child");
    expect(findEventsByType(events, "turn.complete")).toEqual([
      expect.objectContaining({
        providerSessionId: "thread_child",
        session: expect.objectContaining({
          params: expect.objectContaining({ sessionId: "thread_child", cwd }),
          displayId: "thread_child",
        }),
      }),
    ]);
  }, 20_000);

  it("switches a fork to the requested model on its first turn/start", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-fork-model-"));
    const command = join(cwd, "fake-codex-app-server.mjs");
    const requestsPath = join(cwd, "requests.jsonl");

    writeFileSync(
      command,
      `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const requestsPath = ${JSON.stringify(requestsPath)};
const rl = createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");

rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id && message.method === "mcpServerStatus/list") { process.stdout.write(JSON.stringify({ id: message.id, result: { data: [], nextCursor: null } }) + "\\n"); return; }
  if (message.id && message.method === "initialize") {
    send({ id: message.id, result: {} });
    return;
  }
  if (message.id && message.method === "thread/goal/get") {
    send({ id: message.id, result: { goal: null } });
    return;
  }
  if (message.method === "initialized") return;
  if (message.id && ["thread/fork", "thread/resume", "thread/start", "turn/start"].includes(message.method)) {
    appendFileSync(requestsPath, JSON.stringify({ method: message.method, params: message.params }) + "\\n");
  }
  if (message.id && message.method === "thread/fork") {
    send({ id: message.id, result: { thread: { id: "thread_child" }, model: "gpt-5", modelProvider: "openai" } });
    return;
  }
  if (message.id && message.method === "turn/start") {
    send({ id: message.id, result: {} });
    send({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: message.params.threadId, turn: { id: "turn_child", status: "inProgress" } },
    });
    send({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: message.params.threadId, turn: { id: "turn_child", status: "completed" } },
    });
  }
});
`,
    );
    chmodSync(command, 0o755);

    const provider = createCodexRuntimeProvider({ command, defaultModel: "gpt-5" });
    const session = provider.startSession(
      makeStartRequest(["child turn"], {
        cwd,
        model: "gpt-5.5",
        resume: "thread_parent",
        forkSession: true,
      }),
    );

    await collectEvents(session.events);
    const requests = readFileSync(requestsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));

    expect(requests.map((request) => request.method)).toEqual(["thread/fork", "turn/start"]);
    expect(requests[0]?.params.model).toBeNull();
    // The fork inherited gpt-5, so its first turn switches to the requested model.
    expect(requests[1]?.params.model).toBe("gpt-5.5");
  }, 20_000);

  it("passes max/ultra effort as model_reasoning_effort in app-server thread/start and thread/resume", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-effort-appserver-"));
    const command = join(cwd, "fake-codex-app-server.mjs");
    const requestsPath = join(cwd, "thread-requests.jsonl");

    writeFileSync(
      command,
      `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const requestsPath = ${JSON.stringify(requestsPath)};
const rl = createInterface({ input: process.stdin });
const send = (message) => {
  process.stdout.write(JSON.stringify(message) + "\\n");
};

rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id && message.method === "mcpServerStatus/list") { process.stdout.write(JSON.stringify({ id: message.id, result: { data: [], nextCursor: null } }) + "\\n"); return; }
  if (message.id && message.method === "initialize") {
    send({ id: message.id, result: {} });
    return;
  }
  if (message.id && message.method === "thread/goal/get") {
    send({ id: message.id, result: { goal: null } });
    return;
  }
  if (message.method === "initialized") return;
  if (message.id && (message.method === "thread/start" || message.method === "thread/resume")) {
    appendFileSync(requestsPath, JSON.stringify({ method: message.method, params: message.params }) + "\\n");
    send({
      id: message.id,
      result: { thread: { id: message.params.threadId ?? "thread_effort" }, model: "gpt-5.6-sol", modelProvider: "openai" },
    });
    return;
  }
  if (message.id && message.method === "turn/start") {
    send({ id: message.id, result: {} });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: message.params.threadId, turn: { id: "turn_effort", status: "inProgress" } } });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: message.params.threadId, turn: { id: "turn_effort", status: "completed" } } });
  }
});
`,
    );
    chmodSync(command, 0o755);

    const provider = createCodexRuntimeProvider({ command, defaultModel: "gpt-5" });

    const started = provider.startSession(makeStartRequest(["start"], { cwd, model: "gpt-5.6-sol", effort: "max" }));
    await collectEvents(started.events);

    const resumed = provider.startSession(
      makeStartRequest(["resume"], { cwd, model: "gpt-5.6-sol", effort: "ultra", resume: "thread_prev" }),
    );
    await collectEvents(resumed.events);

    const threadRequests = readFileSync(requestsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));

    const startRequest = threadRequests.find((request) => request.method === "thread/start");
    const resumeRequest = threadRequests.find((request) => request.method === "thread/resume");

    expect(startRequest?.params.config.model_reasoning_effort).toBe("max");
    expect(resumeRequest?.params.config.model_reasoning_effort).toBe("ultra");
  }, 20_000);

  it("passes Ravi runtime env to the Codex app-server process", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-env-"));
    const command = join(cwd, "fake-codex-app-server.mjs");
    const envPath = join(cwd, "env.json");
    const argsPath = join(cwd, "args.json");
    writeFileSync(
      command,
      `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

writeFileSync(${JSON.stringify(argsPath)}, JSON.stringify(process.argv.slice(2)));
writeFileSync(${JSON.stringify(envPath)}, JSON.stringify({
  RAVI_CONTEXT_KEY: process.env.RAVI_CONTEXT_KEY,
  RAVI_SESSION_NAME: process.env.RAVI_SESSION_NAME,
  RAVI_AGENT_ID: process.env.RAVI_AGENT_ID,
}));

const rl = createInterface({ input: process.stdin });
const send = (message) => {
  process.stdout.write(JSON.stringify(message) + "\\n");
};

rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id && message.method === "mcpServerStatus/list") { process.stdout.write(JSON.stringify({ id: message.id, result: { data: [], nextCursor: null } }) + "\\n"); return; }
  if (message.id && message.method === "initialize") {
    send({ id: message.id, result: {} });
    return;
  }
  if (message.method === "initialized") return;
  if (message.id && message.method === "thread/start") {
    send({ id: message.id, result: { thread: { id: "thread_env" }, model: "gpt-5.4", modelProvider: "openai" } });
    return;
  }
  if (message.id && message.method === "turn/start") {
    send({ id: message.id, result: {} });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "thread_env", turn: { id: "turn_env", status: "inProgress" } } });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thread_env", turn: { id: "turn_env", status: "completed" } } });
  }
});
`,
    );
    chmodSync(command, 0o755);

    const provider = createCodexRuntimeProvider({ command, defaultModel: "gpt-5" });
    const session = provider.startSession(
      makeStartRequest(["env"], {
        cwd,
        env: {
          PATH: process.env.PATH ?? "",
          RAVI_CODEX_TRANSPORT: "stdio",
          RAVI_CONTEXT_KEY: "rctx_test_env",
          RAVI_SESSION_NAME: "dev",
          RAVI_AGENT_ID: "dev",
        },
      }),
    );

    const events = await collectEvents(session.events);
    expect(findEventsByType(events, "turn.complete")).toHaveLength(1);
    expect(JSON.parse(readFileSync(envPath, "utf8"))).toEqual({
      RAVI_CONTEXT_KEY: "rctx_test_env",
      RAVI_SESSION_NAME: "dev",
      RAVI_AGENT_ID: "dev",
    });
    const args = JSON.parse(readFileSync(argsPath, "utf8")) as string[];
    expect(args).toContain("features.codex_hooks=true");
    expect(args).toContain("features.hooks=true");
    expect(args).toContain("shell_environment_policy.inherit=all");
    expect(args).toContain("shell_environment_policy.ignore_default_excludes=true");
    expect(args).toContain(
      'shell_environment_policy.include_only=["RAVI_*","CODEX_HOME","PATH","HOME","USER","LOGNAME","SHELL","TMPDIR","TMP","TEMP","LANG","LC_*"]',
    );
  }, 20_000);

  it("respawns the app-server when Ravi runtime env changes between turns", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-env-refresh-"));
    const command = join(cwd, "fake-codex-app-server.mjs");
    const envPath = join(cwd, "env.jsonl");
    writeFileSync(
      command,
      `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";

appendFileSync(${JSON.stringify(envPath)}, JSON.stringify({
  RAVI_CONTEXT_KEY: process.env.RAVI_CONTEXT_KEY,
  RAVI_SESSION_NAME: process.env.RAVI_SESSION_NAME,
}) + "\\n");

const send = (ws, message) => ws.send(JSON.stringify(message));
const server = Bun.serve({
  port: 0,
  fetch(request, server) {
    if (server.upgrade(request)) return;
    return new Response("upgrade required", { status: 426 });
  },
  websocket: {
    message(ws, payload) {
      const message = JSON.parse(String(payload));
      if (message.id && message.method === "mcpServerStatus/list") {
        send(ws, { id: message.id, result: { data: [], nextCursor: null } });
        return;
      }
      if (message.id && message.method === "initialize") {
        send(ws, { id: message.id, result: {} });
        return;
      }
      if (message.id && message.method === "thread/goal/get") {
        send(ws, { id: message.id, result: { goal: null } });
        return;
      }
      if (message.method === "initialized") return;
      if (message.id && (message.method === "thread/start" || message.method === "thread/resume")) {
        send(ws, { id: message.id, result: { thread: { id: "thread_env_refresh" }, model: "gpt-5.4", modelProvider: "openai" } });
        return;
      }
      if (message.id && message.method === "turn/start") {
        send(ws, { id: message.id, result: {} });
        send(ws, { jsonrpc: "2.0", method: "turn/started", params: { threadId: "thread_env_refresh", turn: { id: "turn_env_refresh", status: "inProgress" } } });
        send(ws, { jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thread_env_refresh", turn: { id: "turn_env_refresh", status: "completed" } } });
      }
    },
  },
});
process.stderr.write("listening on: ws://127.0.0.1:" + server.port + "\\n");
process.on("SIGTERM", () => {
  server.stop(true);
  process.exit(0);
});
`,
    );
    chmodSync(command, 0o755);

    const env = {
      PATH: process.env.PATH ?? "",
      RAVI_CODEX_TRANSPORT: "websocket",
      RAVI_CONTEXT_KEY: "rctx_first",
      RAVI_SESSION_NAME: "dev",
    };
    async function* prompt() {
      yield {
        type: "user" as const,
        message: { role: "user" as const, content: "first" },
        session_id: "",
        parent_tool_use_id: null,
      };
      env.RAVI_CONTEXT_KEY = "rctx_second";
      yield {
        type: "user" as const,
        message: { role: "user" as const, content: "second" },
        session_id: "",
        parent_tool_use_id: null,
      };
    }

    const provider = createCodexRuntimeProvider({ command, defaultModel: "gpt-5" });
    const session = provider.startSession(
      makeStartRequest([], {
        prompt: prompt(),
        cwd,
        env,
      }),
    );

    const events = await collectEvents(session.events);
    expect(findEventsByType(events, "turn.complete")).toHaveLength(2);
    expect(
      readFileSync(envPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).RAVI_CONTEXT_KEY),
    ).toEqual(["rctx_first", "rctx_second"]);
  }, 20_000);

  it("classifies a clean exit without a terminal event as a recoverable transport failure", async () => {
    const { transport } = createMockTransport([
      () => ({
        events: (async function* () {})(),
        result: Promise.resolve({ exitCode: 0, signal: null, stderr: "" }),
      }),
    ]);
    const provider = createCodexRuntimeProvider({ transport: transport as any, defaultModel: "gpt-5" });
    const session = provider.startSession(makeStartRequest(["retry me"]));

    const events = await collectEvents(session.events);

    expect(findEventsByType(events, "turn.failed")).toEqual([
      expect.objectContaining({
        error: "Codex CLI exited without a terminal event (code 0)",
        recoverable: true,
        failureKind: "transport",
      }),
    ]);
  });

  it("an exit without a terminal event still reports the session's own thread, the one Codex named", async () => {
    const { transport } = createMockTransport([
      () => ({
        events: (async function* () {
          yield { type: "thread.started", thread_id: "thread_named" };
          yield { type: "turn.started", thread_id: "thread_named", turn_id: "turn_1" };
        })(),
        result: Promise.resolve({ exitCode: 1, signal: null, stderr: "" }),
      }),
    ]);
    const provider = createCodexRuntimeProvider({ transport: transport as any, defaultModel: "gpt-5" });
    const events = await collectEvents(provider.startSession(makeStartRequest(["named then lost"])).events);
    expect(findEventsByType(events, "turn.failed")).toEqual([
      expect.objectContaining({ providerSessionId: "thread_named", failureKind: "transport" }),
    ]);
  });

  it("keeps native stderr out of the turn error when the process exits without a terminal event", async () => {
    const threadId = "019a0000-1111-7222-8333-444455556666";
    const stderr =
      `\u001b[2m2026-10-23T14:53:40.282103Z\u001b[0m \u001b[33m WARN\u001b[0m ` +
      `\u001b[2mcodex_thread_store::local::live_writer\u001b[0m: failed to project durable rollout for ${threadId}: ` +
      `thread-store internal error: thread history projection for ${threadId} expected ordinal 2, got 1\n`;
    const { transport } = createMockTransport([
      () => ({
        events: (async function* () {})(),
        result: Promise.resolve({ exitCode: 1, signal: null, stderr }),
      }),
    ]);
    const provider = createCodexRuntimeProvider({ transport: transport as any, defaultModel: "gpt-5" });
    const session = provider.startSession(makeStartRequest(["oi"]));

    const events = await collectEvents(session.events);
    const failures = findEventsByType(events, "turn.failed");

    expect(failures).toEqual([
      expect.objectContaining({
        error: "Codex CLI exited without a terminal event (code 1)",
        recoverable: true,
        failureKind: "transport",
      }),
    ]);
    expect(failures[0]?.error).not.toContain("WARN");
    expect(failures[0]?.error).not.toContain(threadId);
    expect(failures[0]?.rawEvent).toMatchObject({ type: "process.exit", exitCode: 1, signal: null });
    const diagnostic = String(failures[0]?.rawEvent?.message);
    expect(diagnostic).toContain("WARN codex_thread_store::local::live_writer");
    expect(diagnostic).not.toContain("\u001b");
  });

  it("names the signal when the process is killed without a terminal event", async () => {
    const { transport } = createMockTransport([
      () => ({
        events: (async function* () {})(),
        result: Promise.resolve({ exitCode: null, signal: "SIGKILL" as NodeJS.Signals, stderr: "" }),
      }),
    ]);
    const provider = createCodexRuntimeProvider({ transport: transport as any, defaultModel: "gpt-5" });
    const session = provider.startSession(makeStartRequest(["oi"]));

    const events = await collectEvents(session.events);

    expect(findEventsByType(events, "turn.failed")).toEqual([
      expect.objectContaining({
        error: "Codex CLI exited without a terminal event (signal SIGKILL)",
        failureKind: "transport",
      }),
    ]);
  });

  it("treats a dropped app-server connection as a recoverable transport failure", async () => {
    const secret = ["fixture", "transport", "credential"].join("-");
    const cause = new Error("codex websocket closed (code=1006, reason=n/a)", {
      cause: new Error(`upstream refused token=${secret}`),
    });
    const { transport } = createMockTransport([
      () => ({
        events: (async function* () {
          yield { type: "turn.started" };
          throw new CodexAppServerTransportError(cause);
        })(),
        result: Promise.resolve({ exitCode: 1, signal: null, stderr: "\u001b[33m WARN\u001b[0m codex_core: gone\n" }),
      }),
    ]);
    const provider = createCodexRuntimeProvider({ transport: transport as any, defaultModel: "gpt-5" });
    const session = provider.startSession(makeStartRequest(["oi"]));

    const events = await collectEvents(session.events);
    const failures = findEventsByType(events, "turn.failed");

    expect(failures).toEqual([
      expect.objectContaining({
        error: "Codex app-server connection closed without a terminal event",
        recoverable: true,
        failureKind: "transport",
      }),
    ]);
    expect(failures[0]?.rawEvent).toMatchObject({
      type: "process.exit",
      error: "codex websocket closed (code=1006, reason=n/a)",
      message: "WARN codex_core: gone",
      context: { provider: "codex", operation: "app-server transport" },
    });
    expect(failures[0]?.rawEvent?.cause).toContain("codex websocket closed");
    expect(failures[0]?.rawEvent?.cause).toContain("upstream refused");
    expect(JSON.stringify(failures[0])).not.toContain(secret);
  });

  it("keeps a Codex error event as the failure when the connection drops after it", async () => {
    const { transport } = createMockTransport([
      () => ({
        events: (async function* () {
          yield { type: "turn.started" };
          yield { type: "error", message: "The requested model is not available." };
          throw new CodexAppServerTransportError(new Error("codex websocket closed (code=1006, reason=n/a)"));
        })(),
        result: Promise.resolve({ exitCode: 1, signal: null, stderr: "" }),
      }),
    ]);
    const provider = createCodexRuntimeProvider({ transport: transport as any, defaultModel: "gpt-5" });
    const session = provider.startSession(makeStartRequest(["oi"]));

    const events = await collectEvents(session.events);
    const failures = findEventsByType(events, "turn.failed");

    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ error: "The requested model is not available.", recoverable: true });
    expect(failures[0]?.failureKind).toBeUndefined();
  });

  it("does not turn a missing Codex executable into a retryable transport failure", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-missing-bin-"));
    const provider = createCodexRuntimeProvider({ command: join(cwd, "missing-codex"), defaultModel: "gpt-5" });
    const session = provider.startSession(
      makeStartRequest(["oi"], { cwd, env: { PATH: process.env.PATH ?? "", RAVI_CODEX_TRANSPORT: "websocket" } }),
    );

    const events = await collectEvents(session.events);
    const failures = findEventsByType(events, "turn.failed");

    expect(failures).toHaveLength(1);
    expect(failures[0]?.code).toBe("RUNTIME_PROVIDER_UNAVAILABLE");
    expect(failures[0]?.recoverable).toBe(false);
    expect(failures[0]?.failureKind).toBeUndefined();
  });

  it("strips terminal escapes from the stderr diagnostic and keeps its tail", () => {
    expect(codexStderrTail("")).toBeUndefined();
    expect(codexStderrTail("\u001b[2m \u001b[0m\n")).toBeUndefined();
    expect(codexStderrTail("\u001b[33mWARN\u001b[0m a\u0007b\n")).toBe("WARN ab");
    expect(codexStderrTail("WARN a\u0085b\u202Ec\n")).toBe("WARN abc");
    const tail = codexStderrTail(`${"x".repeat(5_000)}END`) ?? "";
    expect(tail.startsWith("...")).toBe(true);
    expect(tail.endsWith("END")).toBe(true);
    expect(tail.length).toBe(2_003);
  });

  it("maps CLI completion events and composes prompts with system instructions", async () => {
    const { calls, transport } = createMockTransport([
      () => ({
        events: (async function* () {
          yield { type: "thread.started", thread_id: "thread_1" };
          yield { type: "turn.started" };
          yield { type: "item.completed", item: { id: "item_0", type: "agent_message", text: "Hello world" } };
          yield {
            type: "turn.completed",
            usage: {
              input_tokens: 11,
              cached_input_tokens: 3,
              output_tokens: 7,
            },
          };
        })(),
      }),
    ]);

    const provider = createCodexRuntimeProvider({ transport: transport as any, defaultModel: "gpt-5" });
    const session = provider.startSession(
      makeStartRequest(["Hello"], {
        model: "sonnet",
        resume: "thread_prev",
        systemPromptAppend: "You are Ravi.",
      }),
    );

    const events = await collectEvents(session.events);
    const assistantMessages = findEventsByType(events, "assistant.message").map((event) => event.text);
    const completions = findEventsByType(events, "turn.complete");

    expect(session.concurrentInputStrategy).toBe("interrupt");
    expect(session.ambiguousTurnRecoveryStrategy).toBe("reconcile_by_client_message_id");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.model).toBeUndefined();
    expect(calls[0]?.resume).toBe("thread_prev");
    expect(calls[0]?.prompt).toBe("Hello");
    expect(calls[0]?.systemPromptAppend).toContain("You are Ravi.");
    expect(calls[0]?.systemPromptAppend).toContain("Ravi may install native Codex skills");
    expect(assistantMessages).toEqual(["Hello world"]);
    expect(completions).toHaveLength(1);
    expect(completions[0]?.providerSessionId).toBe("thread_1");
    expect(completions[0]?.session).toEqual({
      params: {
        sessionId: "thread_1",
        cwd: "/tmp/ravi-codex",
        skillVisibility: expect.objectContaining({
          skills: [],
          loadedSkills: [],
        }),
      },
      displayId: "thread_1",
    });
    expect(completions[0]?.execution).toEqual({
      provider: "openai",
      model: null,
      billingType: "subscription",
    });
    expect(completions[0]?.usage.inputTokens).toBe(8);
    expect(completions[0]?.usage.outputTokens).toBe(7);
    expect(completions[0]?.usage.cacheReadTokens).toBe(3);
  });

  it("chains resumed thread ids only after completed turns", async () => {
    const { calls, transport } = createMockTransport([
      () => ({
        events: (async function* () {
          yield { type: "thread.started", thread_id: "thread_1" };
          yield { type: "turn.started" };
          yield { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } };
        })(),
      }),
      () => ({
        events: (async function* () {
          yield { type: "thread.started", thread_id: "thread_2" };
          yield { type: "turn.started" };
          yield { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } };
        })(),
      }),
    ]);

    const provider = createCodexRuntimeProvider({ transport: transport as any, defaultModel: "gpt-5" });
    const session = provider.startSession(makeStartRequest(["turn one", "turn two"]));

    await collectEvents(session.events);

    expect(calls).toHaveLength(2);
    expect(calls[0]?.resume).toBeUndefined();
    expect(calls[1]?.resume).toBe("thread_1");
  });

  it("passes through explicit Codex model overrides", async () => {
    const { calls, transport } = createMockTransport([
      () => ({
        events: (async function* () {
          yield { type: "thread.started", thread_id: "thread_model" };
          yield { type: "turn.started" };
          yield { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } };
        })(),
      }),
    ]);

    const provider = createCodexRuntimeProvider({ transport: transport as any, defaultModel: "gpt-5" });
    const session = provider.startSession(makeStartRequest(["hello"], { model: "gpt-5.4" }));

    const events = await collectEvents(session.events);
    const completions = findEventsByType(events, "turn.complete");

    expect(calls[0]?.model).toBe("gpt-5.4");
    expect(calls[0]?.effort).toBe("xhigh");
    expect(completions[0]?.execution?.model).toBe("gpt-5.4");
  });

  it("uses xhigh as the Codex effort when the requested effort is invalid", async () => {
    const { calls, transport } = createMockTransport([
      () => ({
        events: (async function* () {
          yield { type: "thread.started", thread_id: "thread_effort" };
          yield { type: "turn.started" };
          yield { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } };
        })(),
      }),
    ]);

    const provider = createCodexRuntimeProvider({ transport: transport as any, defaultModel: "gpt-5" });
    const session = provider.startSession(makeStartRequest(["hello"], { effort: "invalid" as never }));

    await collectEvents(session.events);

    expect(calls[0]?.effort).toBe("xhigh");
  });

  it.each(["max", "ultra"] as const)(
    "propagates the %s effort to the mocked exec transport without renaming the model",
    async (effort) => {
      const { calls, transport } = createMockTransport([
        () => ({
          events: (async function* () {
            yield { type: "thread.started", thread_id: `thread_${effort}` };
            yield { type: "turn.started" };
            yield { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } };
          })(),
        }),
      ]);

      const provider = createCodexRuntimeProvider({ transport: transport as any, defaultModel: "gpt-5" });
      const session = provider.startSession(makeStartRequest(["hello"], { model: "gpt-5.6-sol", effort }));

      await collectEvents(session.events);

      expect(calls[0]?.effort).toBe(effort);
      expect(calls[0]?.model).toBe("gpt-5.6-sol");
    },
  );

  it("loads workspace instructions from AGENTS.md into the Codex system prompt", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-provider-"));
    writeFileSync(join(cwd, "AGENTS.md"), "# Main Agent\n\nUse the Ravi skills when helpful.\n");

    const { calls, transport } = createMockTransport([
      () => ({
        events: (async function* () {
          yield { type: "thread.started", thread_id: "thread_instructions" };
          yield { type: "turn.started" };
          yield { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } };
        })(),
      }),
    ]);

    const provider = createCodexRuntimeProvider({ transport: transport as any, defaultModel: "gpt-5" });
    const session = provider.startSession(
      makeStartRequest(["hello"], {
        cwd,
        systemPromptAppend: "Runtime rules go here.",
      }),
    );

    await collectEvents(session.events);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.systemPromptAppend).toContain(`Workspace instructions loaded from ${join(cwd, "AGENTS.md")}`);
    expect(calls[0]?.systemPromptAppend).toContain("Use the Ravi skills when helpful.");
    expect(calls[0]?.systemPromptAppend).toContain("Runtime rules go here.");
  });

  it("loads .ravi/rules into the Codex system prompt when the runtime prompt does not carry them", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-provider-"));
    const rulesDir = join(cwd, ".ravi", "rules");
    mkdirSync(rulesDir, { recursive: true });
    writeFileSync(join(rulesDir, "project-tracking.md"), "Track project state before closing tasks.\n");

    const { calls, transport } = createMockTransport([
      () => ({
        events: (async function* () {
          yield { type: "thread.started", thread_id: "thread_ravi_rules" };
          yield { type: "turn.started" };
          yield { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } };
        })(),
      }),
    ]);

    const provider = createCodexRuntimeProvider({ transport: transport as any, defaultModel: "gpt-5" });
    const session = provider.startSession(
      makeStartRequest(["hello"], {
        cwd,
        systemPromptAppend: "Runtime rules go here.",
      }),
    );

    await collectEvents(session.events);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.systemPromptAppend).toContain("## Ravi Rules");
    expect(calls[0]?.systemPromptAppend).toContain(`Ravi rules loaded from ${rulesDir}.`);
    expect(calls[0]?.systemPromptAppend).toContain("Track project state before closing tasks.");
    expect(calls[0]?.systemPromptAppend).toContain("Runtime rules go here.");
  });

  it("inserts fallback Ravi Rules after runtime Workspace Instructions", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-provider-"));
    const rulesDir = join(cwd, ".ravi", "rules");
    mkdirSync(rulesDir, { recursive: true });
    writeFileSync(join(cwd, "AGENTS.md"), "# Main Agent\n\nThis workspace should not be loaded twice.\n");
    writeFileSync(join(rulesDir, "project-tracking.md"), "Track project state before closing tasks.\n");

    const { calls, transport } = createMockTransport([
      () => ({
        events: (async function* () {
          yield { type: "thread.started", thread_id: "thread_ravi_rules_order" };
          yield { type: "turn.started" };
          yield { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } };
        })(),
      }),
    ]);

    const provider = createCodexRuntimeProvider({ transport: transport as any, defaultModel: "gpt-5" });
    const session = provider.startSession(
      makeStartRequest(["hello"], {
        cwd,
        systemPromptAppend: [
          "## Workspace Instructions",
          "",
          "Workspace instructions loaded from runtime.",
          "",
          "## Agent Instructions",
          "",
          "Agent-specific rules.",
        ].join("\n"),
      }),
    );

    await collectEvents(session.events);

    expect(calls).toHaveLength(1);
    const systemPromptAppend = calls[0]?.systemPromptAppend ?? "";
    expect(systemPromptAppend.match(/## Workspace Instructions/g)?.length).toBe(1);
    expect(systemPromptAppend.match(/## Ravi Rules/g)?.length).toBe(1);
    expect(systemPromptAppend).toContain("Track project state before closing tasks.");
    expect(systemPromptAppend).not.toContain("This workspace should not be loaded twice.");
    expect(systemPromptAppend.indexOf("## Workspace Instructions")).toBeLessThan(
      systemPromptAppend.indexOf("## Ravi Rules"),
    );
    expect(systemPromptAppend.indexOf("## Ravi Rules")).toBeLessThan(
      systemPromptAppend.indexOf("## Agent Instructions"),
    );
  });

  it("does not duplicate workspace instructions when the runtime prompt already carries them", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-provider-"));
    const rulesDir = join(cwd, ".ravi", "rules");
    mkdirSync(rulesDir, { recursive: true });
    writeFileSync(join(cwd, "AGENTS.md"), "# Main Agent\n\nThis should not be loaded twice.\n");
    writeFileSync(join(rulesDir, "project-tracking.md"), "This rule should not be loaded twice.\n");

    const { calls, transport } = createMockTransport([
      () => ({
        events: (async function* () {
          yield { type: "thread.started", thread_id: "thread_deduped_instructions" };
          yield { type: "turn.started" };
          yield { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } };
        })(),
      }),
    ]);

    const provider = createCodexRuntimeProvider({ transport: transport as any, defaultModel: "gpt-5" });
    const session = provider.startSession(
      makeStartRequest(["hello"], {
        cwd,
        systemPromptAppend: [
          "## Workspace Instructions",
          "",
          "Workspace instructions loaded from runtime.",
          "",
          "## Ravi Rules",
          "",
          "Ravi rules loaded from runtime.",
          "",
          "## Runtime",
          "",
          "Runtime rules go here.",
        ].join("\n"),
      }),
    );

    await collectEvents(session.events);

    expect(calls).toHaveLength(1);
    const systemPromptAppend = calls[0]?.systemPromptAppend ?? "";
    expect(systemPromptAppend.match(/## Workspace Instructions/g)?.length).toBe(1);
    expect(systemPromptAppend.match(/## Ravi Rules/g)?.length).toBe(1);
    expect(systemPromptAppend).toContain("Workspace instructions loaded from runtime.");
    expect(systemPromptAppend).toContain("Ravi rules loaded from runtime.");
    expect(systemPromptAppend).not.toContain("This should not be loaded twice.");
    expect(systemPromptAppend).not.toContain("This rule should not be loaded twice.");
  });

  it("migrates legacy CLAUDE.md workspaces before loading Codex instructions", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-provider-"));
    writeFileSync(join(cwd, "CLAUDE.md"), "# Main Agent\n\nUse the Ravi skills when helpful.\n");
    writeFileSync(join(cwd, "AGENTS.md"), buildGeneratedAgentsBridge());

    const { calls, transport } = createMockTransport([
      () => ({
        events: (async function* () {
          yield { type: "thread.started", thread_id: "thread_legacy_instructions" };
          yield { type: "turn.started" };
          yield { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } };
        })(),
      }),
    ]);

    const provider = createCodexRuntimeProvider({ transport: transport as any, defaultModel: "gpt-5" });
    const session = provider.startSession(
      makeStartRequest(["hello"], {
        cwd,
        systemPromptAppend: "Runtime rules go here.",
      }),
    );

    await collectEvents(session.events);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.systemPromptAppend).toContain(`Workspace instructions loaded from ${join(cwd, "AGENTS.md")}`);
    expect(calls[0]?.systemPromptAppend).toContain("Use the Ravi skills when helpful.");
  });

  it("prepareSession creates a CLAUDE.md compatibility bridge for AGENTS-first workspaces", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-provider-"));
    writeFileSync(join(cwd, "AGENTS.md"), "# Main Agent\n\nUse the Ravi skills when helpful.\n");

    const provider = createCodexRuntimeProvider({ defaultModel: "gpt-5" });
    provider.prepareSession?.({ agentId: "main", cwd, plugins: [] });

    expect(existsSync(join(cwd, "CLAUDE.md"))).toBe(true);
  });

  it("includes synchronized Ravi skill names in the Codex system prompt", async () => {
    const { calls, transport } = createMockTransport([
      () => ({
        events: (async function* () {
          yield { type: "thread.started", thread_id: "thread_skills" };
          yield { type: "turn.started" };
          yield { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } };
        })(),
      }),
    ]);

    const provider = createCodexRuntimeProvider({
      transport: transport as any,
      defaultModel: "gpt-5",
      syncSkills: () => ["ravi-system-events", "ravi-system-agents-manager"],
    });

    provider.prepareSession?.({
      agentId: "main",
      cwd: "/tmp/ravi-codex",
      plugins: [{ type: "local", path: "/tmp/ravi/plugins/ravi-system" }],
    });

    const session = provider.startSession(makeStartRequest(["hello"]));
    const events = await collectEvents(session.events);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.systemPromptAppend).toContain("Ravi synchronized these Codex skills for this session:");
    expect(calls[0]?.systemPromptAppend).toContain("- ravi-system-events");
    expect(calls[0]?.systemPromptAppend).toContain("- ravi-system-agents-manager");
    expect(session.skillVisibility?.loadedSkills).toEqual([]);
    expect(session.skillVisibility?.skills.map((skill) => skill.id)).toEqual([
      "ravi-system-agents-manager",
      "ravi-system-events",
    ]);

    const completion = findEventsByType(events, "turn.complete")[0];
    const skillVisibility = completion?.session?.params?.skillVisibility as any;
    expect(skillVisibility.loadedSkills).toEqual([]);
    expect(skillVisibility.skills.map((skill: any) => skill.state)).toEqual(["advertised", "advertised"]);
  });

  it("filters the synchronized catalog with the resolved agent allowlist", async () => {
    const { calls, transport } = createMockTransport([
      () => ({
        events: (async function* () {
          yield { type: "thread.started", thread_id: "thread_filtered_skills" };
          yield { type: "turn.started" };
          yield { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } };
        })(),
      }),
    ]);
    const provider = createCodexRuntimeProvider({
      transport: transport as any,
      defaultModel: "gpt-5",
      syncSkills: () => ["ravi-system-events", "ravi-user-skills-tiny"],
    });

    provider.prepareSession?.({
      agentId: "agent-a",
      cwd: "/tmp/ravi-codex-filtered",
      plugins: [],
    });
    const session = provider.startSession(
      makeStartRequest(["hello"], {
        cwd: "/tmp/ravi-codex-filtered",
        allowedSkills: ["events"],
      }),
    );
    await collectEvents(session.events);

    expect(calls[0]?.systemPromptAppend).toContain("- ravi-system-events");
    expect(calls[0]?.systemPromptAppend).not.toContain("ravi-user-skills-tiny");
    expect(session.skillVisibility?.skills.map((skill) => skill.id)).toEqual(["ravi-system-events"]);
  });

  it("hides pinned Library skills of other agents without an allowlist", async () => {
    const { calls, transport } = createMockTransport([
      () => ({
        events: (async function* () {
          yield { type: "thread.started", thread_id: "thread_hidden_library" };
          yield { type: "turn.started" };
          yield { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } };
        })(),
      }),
    ]);
    const provider = createCodexRuntimeProvider({
      transport: transport as any,
      defaultModel: "gpt-5",
      syncSkills: () => ["ravi-system-events", "ravi-library-org-mine", "ravi-library-org-theirs"],
    });

    provider.prepareSession?.({ agentId: "agent-a", cwd: "/tmp/ravi-codex-hidden", plugins: [] });
    const session = provider.startSession(
      makeStartRequest(["hello"], {
        cwd: "/tmp/ravi-codex-hidden",
        hiddenSkills: ["ravi-library-org-theirs"],
      }),
    );
    await collectEvents(session.events);

    expect(calls[0]?.systemPromptAppend).toContain("- ravi-library-org-mine");
    expect(calls[0]?.systemPromptAppend).not.toContain("ravi-library-org-theirs");
    expect((calls[0] as { hiddenSkills?: string[] } | undefined)?.hiddenSkills).toEqual(["ravi-library-org-theirs"]);
    expect(session.skillVisibility?.skills.map((skill) => skill.id)).toEqual([
      "ravi-library-org-mine",
      "ravi-system-events",
    ]);
  });

  it("disables hidden Library skills with or without an allowlist", () => {
    const cwd = join(tmpdir(), "ravi-codex-hidden-filter");
    const mine = join(cwd, "skills", "ravi-library-org-mine", "SKILL.md");
    const theirs = join(cwd, "skills", "ravi-library-org-theirs", "SKILL.md");
    const tiny = join(cwd, "skills", "ravi-user-skills-tiny", "SKILL.md");
    const inventory = {
      data: [
        {
          cwd,
          skills: [
            { name: "org-mine", path: mine },
            { name: "org-theirs", path: theirs },
            { name: "tiny", path: tiny },
          ],
        },
      ],
    };

    expect(buildCodexDisabledSkillConfig(inventory, cwd, undefined, ["ravi-library-org-theirs"])).toEqual([
      { path: theirs, enabled: false },
    ]);
    expect(
      buildCodexDisabledSkillConfig(inventory, cwd, ["ravi-library-org-mine"], ["ravi-library-org-theirs"]),
    ).toEqual([
      { path: theirs, enabled: false },
      { path: tiny, enabled: false },
    ]);
  });

  it("builds native Codex disable entries for every skill outside the allowlist", () => {
    const cwd = join(tmpdir(), "ravi-codex-native-filter");
    const config = buildCodexDisabledSkillConfig(
      {
        data: [
          {
            cwd,
            skills: [
              { name: "ravi-system-events", path: join(cwd, "skills", "ravi-system-events", "SKILL.md") },
              { name: "tiny", path: join(cwd, "skills", "ravi-user-skills-tiny", "SKILL.md") },
            ],
          },
        ],
      },
      cwd,
      ["events"],
    );

    expect(config).toEqual([{ path: join(cwd, "skills", "ravi-user-skills-tiny", "SKILL.md"), enabled: false }]);
  });

  it("enables one native alias per logical skill and keeps an available baseline fallback", () => {
    const cwd = join(tmpdir(), "ravi-codex-native-aliases");
    const userSessions = join(cwd, "skills", "ravi-user-skills-sessions", "SKILL.md");
    const systemSessions = join(cwd, "skills", "ravi-system-sessions", "SKILL.md");
    const userSkillCreator = join(cwd, "skills", "ravi-user-skills-skill-creator", "SKILL.md");

    const config = buildCodexDisabledSkillConfig(
      {
        data: [
          {
            cwd,
            skills: [
              { name: "sessions", path: userSessions },
              { name: "sessions", path: systemSessions },
              { name: "skill-creator", path: userSkillCreator },
            ],
          },
        ],
      },
      cwd,
      ["sessions", "ravi-system-sessions", "skill-creator", "ravi-system-skill-creator"],
    );

    expect(config).toEqual([{ path: userSessions, enabled: false }]);
  });

  it("fails closed when Codex cannot return its native skill inventory", () => {
    expect(() => buildCodexDisabledSkillConfig({ data: [] }, "/tmp/missing", ["events"])).toThrow(
      "Codex skill inventory is unavailable",
    );
  });

  it("omits the advertised skill-name catalog on CLI-only Codex starts", async () => {
    const { calls, transport } = createMockTransport([
      () => ({
        events: (async function* () {
          yield { type: "thread.started", thread_id: "thread_cli_catalog" };
          yield { type: "turn.started" };
          yield { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } };
        })(),
      }),
    ]);

    const provider = createCodexRuntimeProvider({
      transport: transport as any,
      defaultModel: "gpt-5",
      syncSkills: () => ["ravi-system-events", "ravi-system-agents-manager"],
    });

    provider.prepareSession?.({
      agentId: "main",
      cwd: "/tmp/ravi-codex",
      plugins: [{ type: "local", path: "/tmp/ravi/plugins/ravi-system" }],
    });

    const session = provider.startSession(
      makeStartRequest(["hello"], { omitAdvertisedSkillCatalog: true, effort: "high" }),
    );
    await collectEvents(session.events);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.systemPromptAppend).not.toContain("Ravi synchronized these Codex skills for this session:");
    expect(calls[0]?.systemPromptAppend).not.toContain("- ravi-system-events");
    expect(calls[0]?.systemPromptAppend).not.toContain("- ravi-system-agents-manager");
    expect(calls[0]?.effort).toBe("high");
  });

  it("marks Codex skills loaded from app-server instruction sources", async () => {
    const codexHome = mkdtempSync(join(tmpdir(), "ravi-codex-skills-"));
    const originalCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = codexHome;

    try {
      const { transport } = createMockTransport([
        () => ({
          events: (async function* () {
            yield { type: "thread.started", thread_id: "thread_skill_sources" };
            yield { type: "turn.started" };
            yield {
              type: "turn.completed",
              usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 },
              instruction_sources: [join(codexHome, "skills", "ravi-system-events", "SKILL.md")],
            };
          })(),
        }),
      ]);

      const provider = createCodexRuntimeProvider({
        transport: transport as any,
        defaultModel: "gpt-5",
        syncSkills: () => ["ravi-system-events", "ravi-system-agents-manager"],
      });

      provider.prepareSession?.({
        agentId: "main",
        cwd: "/tmp/ravi-codex",
        plugins: [{ type: "local", path: "/tmp/ravi/plugins/ravi-system" }],
      });

      const session = provider.startSession(makeStartRequest(["hello"]));
      const events = await collectEvents(session.events);
      const completion = findEventsByType(events, "turn.complete")[0];
      const skillVisibility = completion?.session?.params?.skillVisibility as any;

      expect(skillVisibility.loadedSkills).toEqual(["ravi-system-events"]);
      expect(skillVisibility.skills).toEqual([
        expect.objectContaining({ id: "ravi-system-agents-manager", state: "advertised", confidence: "declared" }),
        expect.objectContaining({ id: "ravi-system-events", state: "loaded", confidence: "observed" }),
      ]);
    } finally {
      if (originalCodexHome === undefined) {
        delete process.env.CODEX_HOME;
      } else {
        process.env.CODEX_HOME = originalCodexHome;
      }
    }
  });

  it("maps agent message delta events into runtime text.delta chunks", async () => {
    const { transport } = createMockTransport([
      () => ({
        events: (async function* () {
          yield { type: "thread.started", thread_id: "thread_delta" };
          yield { type: "turn.started" };
          yield { type: "agent_message.delta", delta: "Hello" };
          yield { type: "agent_message.delta", delta: " world" };
          yield { type: "item.completed", item: { id: "item_0", type: "agent_message", text: "Hello world" } };
          yield {
            type: "turn.completed",
            usage: { input_tokens: 5, cached_input_tokens: 0, output_tokens: 2 },
            model: "gpt-5.4",
            model_provider: "openai",
          };
        })(),
      }),
    ]);

    const provider = createCodexRuntimeProvider({ transport: transport as any, defaultModel: "gpt-5" });
    const session = provider.startSession(makeStartRequest(["hello"]));

    const events = await collectEvents(session.events);
    const deltas = findEventsByType(events, "text.delta").map((event) => event.text);
    const completions = findEventsByType(events, "turn.complete");

    expect(deltas).toEqual(["Hello", " world"]);
    expect(completions[0]?.execution).toEqual({
      provider: "openai",
      model: "gpt-5.4",
      billingType: "subscription",
    });
  });

  it("emits explicit tool lifecycle events for command execution and file changes", async () => {
    const { transport } = createMockTransport([
      () => ({
        events: (async function* () {
          yield { type: "thread.started", thread_id: "thread_tools" };
          yield { type: "turn.started" };
          yield {
            type: "item.started",
            item: {
              id: "cmd_1",
              type: "command_execution",
              command: "/bin/zsh -lc pwd",
              status: "in_progress",
            },
          };
          yield {
            type: "item.completed",
            item: {
              id: "cmd_1",
              type: "command_execution",
              command: "/bin/zsh -lc pwd",
              aggregated_output: "/tmp/ravi-codex\n",
              exit_code: 0,
              status: "completed",
            },
          };
          yield {
            type: "item.completed",
            item: {
              id: "fc_1",
              type: "file_change",
              changes: [{ path: "/tmp/ravi-codex/hi.txt", kind: "add" }],
              status: "completed",
            },
          };
          yield { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } };
        })(),
      }),
    ]);

    const provider = createCodexRuntimeProvider({ transport: transport as any, defaultModel: "gpt-5" });
    const session = provider.startSession(makeStartRequest(["tools"]));

    const events = await collectEvents(session.events);
    const toolStarts = findEventsByType(events, "tool.started");
    const toolCompleted = findEventsByType(events, "tool.completed");

    expect(toolStarts).toHaveLength(2);
    expect(toolStarts[0]?.toolUse).toEqual({
      id: "cmd_1",
      name: "shell",
      input: { command: "/bin/zsh -lc pwd" },
    });
    expect(toolStarts[1]?.toolUse).toEqual({
      id: "fc_1",
      name: "file_change",
      input: { changes: [{ path: "/tmp/ravi-codex/hi.txt", kind: "add" }] },
    });
    expect(toolCompleted[0]?.toolUseId).toBe("cmd_1");
    expect(toolCompleted[0]?.toolName).toBe("shell");
    expect(toolCompleted[0]?.content).toBe("/tmp/ravi-codex\n");
    expect(toolCompleted[1]?.toolUseId).toBe("fc_1");
    expect(toolCompleted[1]?.toolName).toBe("file_change");
    expect(toolCompleted[1]?.content).toEqual([{ path: "/tmp/ravi-codex/hi.txt", kind: "add" }]);
  });

  it("emits native thread, turn, and item graph events with compatibility events", async () => {
    const { transport } = createMockTransport([
      () => ({
        events: (async function* () {
          yield { type: "thread.started", thread_id: "thread_graph", thread: { id: "thread_graph", title: "Graph" } };
          yield {
            type: "turn.started",
            thread_id: "thread_graph",
            turn_id: "turn_graph",
            turn: { id: "turn_graph", status: "in_progress" },
          };
          yield {
            type: "item.started",
            thread_id: "thread_graph",
            turn_id: "turn_graph",
            item: {
              id: "cmd_graph",
              type: "command_execution",
              command: "pwd",
              status: "in_progress",
              parent_id: "turn_graph",
            },
          };
          yield {
            type: "item.completed",
            thread_id: "thread_graph",
            turn_id: "turn_graph",
            item: {
              id: "cmd_graph",
              type: "command_execution",
              command: "pwd",
              aggregated_output: "/tmp/ravi-codex\n",
              status: "completed",
              parent_id: "turn_graph",
            },
          };
          yield {
            type: "agent_message.delta",
            thread_id: "thread_graph",
            turn_id: "turn_graph",
            item_id: "msg_graph",
            delta: "done",
          };
          yield {
            type: "item.completed",
            thread_id: "thread_graph",
            turn_id: "turn_graph",
            item: {
              id: "msg_graph",
              type: "agent_message",
              text: "done",
              status: "completed",
              parent_id: "turn_graph",
            },
          };
          yield {
            type: "turn.completed",
            thread_id: "thread_graph",
            turn_id: "turn_graph",
            usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 },
          };
        })(),
      }),
    ]);

    const provider = createCodexRuntimeProvider({ transport: transport as any, defaultModel: "gpt-5" });
    const session = provider.startSession(makeStartRequest(["graph"]));

    const events = await collectEvents(session.events);
    const threadStarted = findEventsByType(events, "thread.started");
    const turnStarted = findEventsByType(events, "turn.started");
    const itemStarted = findEventsByType(events, "item.started");
    const itemCompleted = findEventsByType(events, "item.completed");
    const deltas = findEventsByType(events, "text.delta");
    const toolStarts = findEventsByType(events, "tool.started");
    const toolCompleted = findEventsByType(events, "tool.completed");
    const assistantMessages = findEventsByType(events, "assistant.message");
    const completions = findEventsByType(events, "turn.complete");

    expect(threadStarted[0]?.thread).toEqual({ id: "thread_graph", title: "Graph" });
    expect(threadStarted[0]?.metadata?.thread?.id).toBe("thread_graph");
    expect(turnStarted[0]?.turn).toEqual({ id: "turn_graph", status: "in_progress" });
    expect(turnStarted[0]?.metadata?.thread?.id).toBe("thread_graph");
    expect(itemStarted[0]?.item).toEqual({
      id: "cmd_graph",
      type: "command_execution",
      status: "in_progress",
      parentId: "turn_graph",
    });
    expect(itemCompleted.map((event) => event.item.id)).toEqual(["cmd_graph", "msg_graph"]);
    expect(deltas[0]?.text).toBe("done");
    expect(deltas[0]?.metadata?.item?.id).toBe("msg_graph");
    expect(toolStarts).toHaveLength(1);
    expect(toolCompleted).toHaveLength(1);
    expect(assistantMessages[0]?.text).toBe("done");
    expect(completions[0]?.providerSessionId).toBe("thread_graph");
    expect(completions[0]?.metadata?.turn?.id).toBe("turn_graph");
  });

  it("maps app-server notifications into the runtime event graph", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-app-server-"));
    const command = join(cwd, "fake-codex-app-server.mjs");
    writeFileSync(
      command,
      `#!/usr/bin/env node
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin });
const send = (message) => {
  process.stdout.write(JSON.stringify(message) + "\\n");
};

rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id && message.method === "mcpServerStatus/list") { process.stdout.write(JSON.stringify({ id: message.id, result: { data: [], nextCursor: null } }) + "\\n"); return; }
  if (message.id && message.method === "initialize") {
    const optOut = message.params?.capabilities?.optOutNotificationMethods ?? [];
    if (optOut.includes("item/commandExecution/outputDelta")) {
      send({ id: message.id, error: { code: -32602, message: "command progress was disabled" } });
      return;
    }
    send({ id: message.id, result: {} });
    return;
  }
  if (message.method === "initialized") {
    return;
  }
  if (message.id && (message.method === "thread/start" || message.method === "thread/resume")) {
    send({
      id: message.id,
      result: {
        thread: { id: "thread_app", title: "App thread" },
        model: "gpt-5.4",
        modelProvider: "openai",
      },
    });
    return;
  }
  if (message.id && message.method === "turn/start") {
    send({ id: message.id, result: {} });
    send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "thread_app", title: "App thread" } } });
    send({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "thread_app", turn: { id: "turn_app", status: "inProgress" } },
    });
    send({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        item: {
          id: "compact_app",
          type: "contextCompaction",
          status: "inProgress",
          parentItemId: "turn_app",
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: {
          id: "compact_app",
          type: "contextCompaction",
          status: "completed",
          parentItemId: "turn_app",
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        item: {
          id: "cmd_app",
          type: "commandExecution",
          command: "pwd",
          status: "inProgress",
          parentItemId: "turn_app",
          processId: 123,
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "item/commandExecution/outputDelta",
      params: {
        threadId: "thread_app",
        turnId: "turn_app",
        itemId: "cmd_app",
        delta: "private command output",
      },
    });
    send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: {
          id: "cmd_app",
          type: "commandExecution",
          command: "pwd",
          status: "completed",
          aggregatedOutput: "/tmp/ravi-codex\\n",
          exitCode: 0,
          parentItemId: "turn_app",
          processId: 123,
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { delta: "done", itemId: "msg_app" },
    });
    send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: {
          id: "msg_app",
          type: "agentMessage",
          text: "done",
          status: "completed",
          phase: "commentary",
          parentItemId: "turn_app",
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "thread/tokenUsage/updated",
      params: { tokenUsage: { last: { inputTokens: 2, cachedInputTokens: 1, outputTokens: 3 } } },
    });
    send({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "thread_app", turn: { id: "turn_app", status: "completed" } },
    });
  }
});
`,
    );
    chmodSync(command, 0o755);

    const provider = createCodexRuntimeProvider({ command, defaultModel: "gpt-5" });
    const session = provider.startSession(makeStartRequest(["app-server"], { cwd }));

    const events = await collectEvents(session.events);
    const threadStarted = findEventsByType(events, "thread.started");
    const turnStarted = findEventsByType(events, "turn.started");
    const itemStarted = findEventsByType(events, "item.started");
    const commandStarted = itemStarted.find((event) => event.item?.type === "command_execution");
    const toolStarted = findEventsByType(events, "tool.started");
    const toolProgress = findEventsByType(events, "tool.progress");
    const assistantMessages = findEventsByType(events, "assistant.message");
    const completions = findEventsByType(events, "turn.complete");
    const statuses = findEventsByType(events, "status").map((event) => event.status);

    expect(statuses).toContain("compacting");
    expect(threadStarted[0]?.thread).toEqual({ id: "thread_app", title: "App thread" });
    expect(turnStarted[0]?.turn).toEqual({ id: "turn_app", status: "in_progress" });
    expect(commandStarted?.item).toEqual({
      id: "cmd_app",
      type: "command_execution",
      status: "in_progress",
      parentId: "turn_app",
    });
    expect(itemStarted[0]?.metadata?.source).toBe("codex.app-server");
    expect(toolStarted[0]?.toolUse).toEqual({
      id: "cmd_app",
      name: "shell",
      input: { command: "pwd" },
    });
    expect(toolProgress).toHaveLength(1);
    expect(toolProgress[0]).toMatchObject({
      type: "tool.progress",
      toolUseId: "cmd_app",
      metadata: {
        nativeEvent: "item/commandExecution/outputDelta",
        item: { id: "cmd_app" },
      },
    });
    expect(JSON.stringify(events)).not.toContain("private command output");
    expect(assistantMessages[0]?.text).toBe("done");
    expect(assistantMessages[0]?.metadata?.item?.phase).toBe("commentary");
    expect(completions[0]?.usage).toEqual({
      inputTokens: 1,
      outputTokens: 3,
      cacheReadTokens: 1,
      cacheCreationTokens: 0,
    });
    expect(completions[0]?.metadata?.thread?.id).toBe("thread_app");
    expect(completions[0]?.metadata?.turn?.id).toBe("turn_app");
  }, 20_000);

  it("executes app-server thread control requests through runtime control", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-thread-control-"));
    const command = join(cwd, "fake-codex-app-server.mjs");
    const logPath = join(cwd, "requests.jsonl");
    writeFileSync(
      command,
      `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin });
const logPath = process.env.RAVI_CODEX_TEST_LOG;
const log = (message) => {
  if (logPath) appendFileSync(logPath, JSON.stringify({ method: message.method, params: message.params ?? {} }) + "\\n");
};
const send = (message) => {
  process.stdout.write(JSON.stringify(message) + "\\n");
};

rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id && message.method === "mcpServerStatus/list") { process.stdout.write(JSON.stringify({ id: message.id, result: { data: [], nextCursor: null } }) + "\\n"); return; }
  if (message.id && message.method) log(message);

  if (message.id && message.method === "initialize") {
    send({ id: message.id, result: {} });
    return;
  }
  if (message.method === "initialized") {
    return;
  }
  if (message.id && message.method === "thread/start") {
    send({
      id: message.id,
      result: { thread: { id: "thread_control", title: "Control thread" }, model: "gpt-5.4", modelProvider: "openai" },
    });
    return;
  }
  if (message.id && message.method === "turn/start") {
    send({ id: message.id, result: {} });
    send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "thread_control", title: "Control thread" } } });
    send({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "thread_control", turn: { id: "turn_control", status: "inProgress" } },
    });
    send({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "thread_control", turn: { id: "turn_control", status: "completed" } },
    });
    return;
  }
  if (message.id && message.method === "thread/list") {
    send({ id: message.id, result: { threads: [{ id: "thread_control", title: "Control thread" }], nextCursor: null } });
    return;
  }
  if (message.id && message.method === "thread/read") {
    send({
      id: message.id,
      result: {
        thread: { id: message.params.threadId, title: "Control thread" },
        turns: message.params.includeTurns ? [{ id: "turn_control", status: "completed" }] : [],
      },
    });
    return;
  }
  if (message.id && message.method === "thread/rollback") {
    send({ id: message.id, result: { thread: { id: message.params.threadId }, rolledBackTurns: message.params.numTurns } });
    return;
  }
  if (message.id && message.method === "thread/fork") {
    send({ id: message.id, result: { thread: { id: "thread_forked", cwd: message.params.cwd ?? null } } });
  }
});
`,
    );
    chmodSync(command, 0o755);

    let releasePrompt!: () => void;
    const promptDone = new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });
    const abortController = new AbortController();
    const provider = createCodexRuntimeProvider({ command, defaultModel: "gpt-5" });
    const session = provider.startSession(
      makeStartRequest([], {
        cwd,
        abortController,
        env: { PATH: process.env.PATH ?? "", RAVI_CODEX_TEST_LOG: logPath, RAVI_CODEX_TRANSPORT: "stdio" },
        prompt: (async function* () {
          yield {
            type: "user" as const,
            message: { role: "user" as const, content: "control" },
            session_id: "",
            parent_tool_use_id: null,
          };
          await promptDone;
        })(),
      }),
    );

    const iterator = session.events[Symbol.asyncIterator]();
    try {
      for (;;) {
        const next = await iterator.next();
        if (next.done) {
          throw new Error("Codex session ended before turn completion");
        }
        if (next.value.type === "turn.complete") {
          break;
        }
      }

      const list = await session.control?.({ operation: "thread.list", limit: 3, searchTerm: "Control" });
      const read = await session.control?.({ operation: "thread.read", includeTurns: false });
      const rollback = await session.control?.({ operation: "thread.rollback", numTurns: 2 });
      const fork = await session.control?.({ operation: "thread.fork", cwd: cwd, path: "forked" });

      expect(list?.ok).toBe(true);
      expect(read?.ok).toBe(true);
      expect(rollback?.ok).toBe(true);
      expect(fork?.ok).toBe(true);
      expect(read?.state?.threadId).toBe("thread_control");
      expect(rollback?.data?.rolledBackTurns).toBe(2);
      expect((fork?.data?.thread as Record<string, unknown> | undefined)?.id).toBe("thread_forked");

      const requests = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(requests.map((request) => request.method)).toEqual([
        "initialize",
        "thread/start",
        "turn/start",
        "thread/list",
        "thread/read",
        "thread/rollback",
        "thread/fork",
      ]);
      expect(requests.find((request) => request.method === "thread/read")?.params).toMatchObject({
        threadId: "thread_control",
        includeTurns: false,
      });
      expect(requests.find((request) => request.method === "thread/fork")?.params).toMatchObject({
        approvalPolicy: "never",
        sandbox: "danger-full-access",
        persistExtendedHistory: true,
      });
    } finally {
      abortController.abort();
      releasePrompt();
      await iterator.return?.();
    }
  }, 20_000);

  it("steers and interrupts an active app-server turn through runtime control", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-turn-control-"));
    const command = join(cwd, "fake-codex-app-server.mjs");
    const logPath = join(cwd, "requests.jsonl");
    writeFileSync(
      command,
      `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin });
const logPath = process.env.RAVI_CODEX_TEST_LOG;
const log = (message) => {
  if (logPath) appendFileSync(logPath, JSON.stringify({ method: message.method, params: message.params ?? {} }) + "\\n");
};
const send = (message) => {
  process.stdout.write(JSON.stringify(message) + "\\n");
};

rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id && message.method === "mcpServerStatus/list") { process.stdout.write(JSON.stringify({ id: message.id, result: { data: [], nextCursor: null } }) + "\\n"); return; }
  if (message.id && message.method) log(message);

  if (message.id && message.method === "initialize") {
    send({ id: message.id, result: {} });
    return;
  }
  if (message.method === "initialized") {
    return;
  }
  if (message.id && message.method === "thread/start") {
    send({
      id: message.id,
      result: { thread: { id: "thread_turn_control", title: "Turn control" }, model: "gpt-5.4", modelProvider: "openai" },
    });
    return;
  }
  if (message.id && message.method === "turn/start") {
    send({ id: message.id, result: {} });
    send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "thread_turn_control", title: "Turn control" } } });
    send({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "thread_turn_control", turn: { id: "turn_live", status: "inProgress" } },
    });
    return;
  }
  if (message.id && message.method === "turn/steer") {
    send({ id: message.id, result: { accepted: true, expectedTurnId: message.params.expectedTurnId } });
    return;
  }
  if (message.id && message.method === "turn/interrupt") {
    send({ id: message.id, result: { accepted: true } });
    send({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "thread_turn_control", turn: { id: "turn_live", status: "interrupted" } },
    });
  }
});
`,
    );
    chmodSync(command, 0o755);

    let releasePrompt!: () => void;
    const promptDone = new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });
    const abortController = new AbortController();
    const provider = createCodexRuntimeProvider({ command, defaultModel: "gpt-5" });
    const session = provider.startSession(
      makeStartRequest([], {
        cwd,
        abortController,
        env: { PATH: process.env.PATH ?? "", RAVI_CODEX_TEST_LOG: logPath, RAVI_CODEX_TRANSPORT: "stdio" },
        prompt: (async function* () {
          yield {
            type: "user" as const,
            message: { role: "user" as const, content: "control" },
            session_id: "",
            parent_tool_use_id: null,
          };
          await promptDone;
        })(),
      }),
    );

    const iterator = session.events[Symbol.asyncIterator]();
    try {
      for (;;) {
        const next = await iterator.next();
        if (next.done) {
          throw new Error("Codex session ended before turn start");
        }
        if (next.value.type === "turn.started") {
          break;
        }
      }

      const steer = await session.control?.({ operation: "turn.steer", text: "use this detail" });
      const interrupt = await session.control?.({ operation: "turn.interrupt" });

      expect(steer?.ok).toBe(true);
      expect(steer?.data?.accepted).toBe(true);
      expect(interrupt?.ok).toBe(true);
      expect(interrupt?.data).toMatchObject({
        interrupted: true,
        pending: false,
        threadId: "thread_turn_control",
        turnId: "turn_live",
      });

      for (;;) {
        const next = await iterator.next();
        if (next.done) {
          throw new Error("Codex session ended before turn interrupt event");
        }
        if (next.value.type === "turn.interrupted") {
          break;
        }
      }

      const requests = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const steerRequest = requests.find((request) => request.method === "turn/steer");
      expect(steerRequest?.params).toMatchObject({
        threadId: "thread_turn_control",
        expectedTurnId: "turn_live",
        input: [{ type: "text", text: "use this detail", text_elements: [] }],
      });
      expect(requests.find((request) => request.method === "turn/interrupt")?.params).toEqual({
        threadId: "thread_turn_control",
        turnId: "turn_live",
      });
    } finally {
      abortController.abort();
      releasePrompt();
      await iterator.return?.();
    }
  }, 20_000);

  it("does not let a late interrupt fallback kill the process running the next turn", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-stale-interrupt-"));
    const command = join(cwd, "fake-codex-app-server.mjs");
    writeFileSync(
      command,
      `#!/usr/bin/env node
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin });
const send = (message) => {
  process.stdout.write(JSON.stringify(message) + "\\n");
};
let turns = 0;

rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id && message.method === "mcpServerStatus/list") { process.stdout.write(JSON.stringify({ id: message.id, result: { data: [], nextCursor: null } }) + "\\n"); return; }
  if (message.id && message.method === "initialize") {
    send({ id: message.id, result: {} });
    return;
  }
  if (message.id && message.method === "thread/start") {
    send({ id: message.id, result: { thread: { id: "thread_stale" }, model: "gpt-5.4", modelProvider: "openai" } });
    return;
  }
  if (message.id && message.method === "turn/start") {
    turns += 1;
    const turnId = "turn_" + turns;
    send({ id: message.id, result: {} });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "thread_stale", turn: { id: turnId, status: "inProgress" } } });
    if (turns === 2) {
      // Outlive the first turn's interrupt timeout (1.5s) plus its kill grace.
      setTimeout(() => {
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "thread_stale", turnId, item: { id: "msg_2", type: "agentMessage", text: "second done" } } });
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thread_stale", turn: { id: turnId, status: "completed" } } });
      }, 2_000);
    }
    return;
  }
  if (message.id && message.method === "turn/interrupt") {
    // Never answer the request: the turn ends on its own notification instead.
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thread_stale", turn: { id: message.params.turnId, status: "interrupted" } } });
  }
});
`,
    );
    chmodSync(command, 0o755);

    let releaseSecond!: () => void;
    const secondReady = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const abortController = new AbortController();
    const provider = createCodexRuntimeProvider({ command, defaultModel: "gpt-5" });
    const session = provider.startSession(
      makeStartRequest([], {
        cwd,
        abortController,
        env: { PATH: process.env.PATH ?? "", RAVI_CODEX_TRANSPORT: "stdio" },
        prompt: (async function* () {
          yield {
            type: "user" as const,
            message: { role: "user" as const, content: "first" },
            session_id: "",
            parent_tool_use_id: null,
          };
          await secondReady;
          yield {
            type: "user" as const,
            message: { role: "user" as const, content: "second" },
            session_id: "",
            parent_tool_use_id: null,
          };
        })(),
      }),
    );

    const iterator = session.events[Symbol.asyncIterator]();
    const terminals: RuntimeEvent[] = [];
    try {
      for (;;) {
        const next = await iterator.next();
        if (next.done) throw new Error("Codex session ended before the first turn started");
        if (next.value.type === "turn.started") break;
      }
      void session.interrupt();
      for (;;) {
        const next = await iterator.next();
        if (next.done) throw new Error("Codex session ended before the first turn was interrupted");
        if (next.value.type === "turn.interrupted") {
          terminals.push(next.value);
          break;
        }
      }
      releaseSecond();
      for (;;) {
        const next = await iterator.next();
        if (next.done) break;
        if (next.value.type === "turn.complete" || next.value.type === "turn.failed") {
          terminals.push(next.value);
          break;
        }
      }

      expect(terminals.map((event) => event.type)).toEqual(["turn.interrupted", "turn.complete"]);
    } finally {
      abortController.abort();
      releaseSecond();
      await iterator.return?.();
    }
  }, 15_000);

  it("keeps a native call that outlives its interrupted turn out of the next turn", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-parked-native-call-"));
    const command = join(cwd, "fake-codex-app-server.mjs");
    writeFileSync(
      command,
      `#!/usr/bin/env node
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin });
const send = (message) => {
  process.stdout.write(JSON.stringify(message) + "\\n");
};
let turns = 0;

rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id && message.method === "mcpServerStatus/list") { send({ id: message.id, result: { data: [], nextCursor: null } }); return; }
  if (message.id === 77 && !message.method) {
    // The old turn's answer reached the process running the next turn: fail that turn so the test sees it.
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thread_parked", turn: { id: "turn_" + turns, status: "failed", error: { message: "stale tool result" } } } });
    return;
  }
  if (message.id && message.method === "initialize") {
    send({ id: message.id, result: {} });
    return;
  }
  if (message.id && (message.method === "thread/start" || message.method === "thread/resume")) {
    send({ id: message.id, result: { thread: { id: "thread_parked" }, model: "gpt-5.4", modelProvider: "openai" } });
    return;
  }
  if (message.id && message.method === "turn/start") {
    turns += 1;
    const turnId = "turn_" + turns;
    send({ id: message.id, result: {} });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "thread_parked", turn: { id: turnId, status: "inProgress" } } });
    if (turns === 1) {
      send({
        jsonrpc: "2.0",
        id: 77,
        method: "item/tool/call",
        params: { callId: "parked_call", threadId: "thread_parked", turnId, tool: "apps_run", arguments: { id: "slow" } },
      });
    } else {
      setTimeout(() => {
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "thread_parked", turnId, item: { id: "msg_2", type: "agentMessage", text: "second done" } } });
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thread_parked", turn: { id: turnId, status: "completed" } } });
      }, 1_000);
    }
    return;
  }
  if (message.id && message.method === "turn/interrupt") {
    send({ id: message.id, result: {} });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thread_parked", turn: { id: message.params.turnId, status: "interrupted" } } });
  }
});
`,
    );
    chmodSync(command, 0o755);

    let handlerEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      handlerEntered = resolve;
    });
    let releaseHandler!: () => void;
    const handlerGate = new Promise<void>((resolve) => {
      releaseHandler = resolve;
    });
    let releaseSecond!: () => void;
    const secondReady = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const abortController = new AbortController();
    const provider = createCodexRuntimeProvider({ command, defaultModel: "gpt-5" });
    const session = provider.startSession(
      makeStartRequest([], {
        cwd,
        abortController,
        env: { PATH: process.env.PATH ?? "", RAVI_CODEX_TRANSPORT: "stdio" },
        dynamicTools: [
          { name: "apps_run", description: "apps_run tool", inputSchema: { type: "object", properties: {} } },
        ],
        handleRuntimeToolCall: async () => {
          handlerEntered();
          await handlerGate;
          return { success: true, contentItems: [{ type: "inputText", text: "old turn result" }] };
        },
        prompt: (async function* () {
          yield {
            type: "user" as const,
            message: { role: "user" as const, content: "first" },
            session_id: "",
            parent_tool_use_id: null,
          };
          await secondReady;
          yield {
            type: "user" as const,
            message: { role: "user" as const, content: "second" },
            session_id: "",
            parent_tool_use_id: null,
          };
        })(),
      }),
    );

    const iterator = session.events[Symbol.asyncIterator]();
    // The session runs as its events are read: keep reading until the handler is entered, without losing an event.
    let pending: Promise<IteratorResult<RuntimeEvent>> | null = null;
    const pull = () => {
      const next = pending ?? iterator.next();
      pending = null;
      return next;
    };
    const secondTurnEvents: RuntimeEvent[] = [];
    try {
      for (;;) {
        pending = pending ?? iterator.next();
        const step = await Promise.race([
          pending.then((next) => ({ next })),
          entered.then(() => ({ next: null as IteratorResult<RuntimeEvent> | null })),
        ]);
        if (!step.next) break;
        pending = null;
        if (step.next.done) throw new Error("Codex session ended before the native call reached its handler");
      }
      void session.interrupt();
      for (;;) {
        const next = await pull();
        if (next.done) throw new Error("Codex session ended before the first turn was interrupted");
        if (next.value.type === "turn.interrupted") break;
      }
      releaseSecond();
      for (;;) {
        const next = await pull();
        if (next.done) throw new Error("Codex session ended before the second turn started");
        secondTurnEvents.push(next.value);
        if (next.value.type === "turn.started") break;
      }
      // The old handler settles while the next turn is the active one.
      releaseHandler();
      for (;;) {
        const next = await pull();
        if (next.done) break;
        secondTurnEvents.push(next.value);
        if (next.value.type === "turn.complete" || next.value.type === "turn.failed") break;
      }

      const types = secondTurnEvents.map((event) => event.type);
      expect(types).toContain("turn.complete");
      expect(types).not.toContain("turn.failed");
      expect(types).not.toContain("tool.result_delivered");
      expect(findEventsByType(secondTurnEvents, "tool.completed")).toEqual([]);
    } finally {
      abortController.abort();
      releaseHandler();
      releaseSecond();
      await iterator.return?.();
    }
  }, 15_000);

  it("routes app-server approval requests through the runtime approval handler", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-approval-"));
    const command = join(cwd, "fake-codex-app-server.mjs");
    writeFileSync(
      command,
      `#!/usr/bin/env node
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin });
const responses = {};
const expected = ["cmd_req", "file_req", "perm_req", "input_req"];
const send = (message) => {
  process.stdout.write(JSON.stringify(message) + "\\n");
};
const finishIfReady = () => {
  if (!expected.every((id) => responses[id])) return;
  send({
    jsonrpc: "2.0",
    method: "item/completed",
    params: {
      item: {
        id: "msg_approval",
        type: "agentMessage",
        text: JSON.stringify(responses),
        status: "completed",
        parentItemId: "turn_approval",
      },
    },
  });
  send({
    jsonrpc: "2.0",
    method: "thread/tokenUsage/updated",
    params: { tokenUsage: { last: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 } } },
  });
  send({
    jsonrpc: "2.0",
    method: "turn/completed",
    params: { threadId: "thread_approval", turn: { id: "turn_approval", status: "completed" } },
  });
};

rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id && message.method === "mcpServerStatus/list") { process.stdout.write(JSON.stringify({ id: message.id, result: { data: [], nextCursor: null } }) + "\\n"); return; }
  if (message.id && !message.method) {
    responses[message.id] = message.result;
    finishIfReady();
    return;
  }
  if (message.id && message.method === "initialize") {
    send({ id: message.id, result: {} });
    return;
  }
  if (message.method === "initialized") {
    return;
  }
  if (message.id && (message.method === "thread/start" || message.method === "thread/resume")) {
    send({
      id: message.id,
      result: {
        thread: { id: "thread_approval", title: "Approval thread" },
        model: "gpt-5.4",
        modelProvider: "openai",
      },
    });
    return;
  }
  if (message.id && message.method === "turn/start") {
    send({ id: message.id, result: {} });
    send({
      jsonrpc: "2.0",
      method: "thread/started",
      params: { thread: { id: "thread_approval", title: "Approval thread" } },
    });
    send({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "thread_approval", turn: { id: "turn_approval", status: "inProgress" } },
    });
    send({
      jsonrpc: "2.0",
      id: "cmd_req",
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "thread_approval",
        turnId: "turn_approval",
        command: "pwd",
        item: {
          id: "cmd_approval",
          type: "commandExecution",
          command: "pwd",
          status: "inProgress",
          parentItemId: "turn_approval",
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: "file_req",
      method: "item/fileChange/requestApproval",
      params: {
        threadId: "thread_approval",
        turnId: "turn_approval",
        item: {
          id: "file_approval",
          type: "fileChange",
          changes: [{ path: "hello.txt", kind: "add" }],
          status: "inProgress",
          parentItemId: "turn_approval",
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: "perm_req",
      method: "item/permissions/requestApproval",
      params: {
        threadId: "thread_approval",
        turnId: "turn_approval",
        permissions: [{ permission: "use", objectType: "tool", objectId: "Bash" }],
      },
    });
    send({
      jsonrpc: "2.0",
      id: "input_req",
      method: "item/tool/requestUserInput",
      params: {
        threadId: "thread_approval",
        turnId: "turn_approval",
        questions: [
          {
            id: "choice",
            question: "Pick one",
            options: [{ label: "A", description: "alpha" }, { label: "B" }],
          },
        ],
      },
    });
  }
});
`,
    );
    chmodSync(command, 0o755);

    const approvalRequests: Array<Parameters<NonNullable<RuntimeStartRequest["approveRuntimeRequest"]>>[0]> = [];
    const provider = createCodexRuntimeProvider({ command, defaultModel: "gpt-5" });
    const session = provider.startSession(
      makeStartRequest(["approval"], {
        cwd,
        approveRuntimeRequest: async (request) => {
          approvalRequests.push(request);
          if (request.kind === "file_change") {
            return { approved: false, reason: "file changes require review" };
          }
          if (request.kind === "permission") {
            return { approved: true, inherited: false, permissions: { Bash: true } };
          }
          if (request.kind === "user_input") {
            return { approved: true, answers: { choice: "A" } };
          }
          return { approved: true, inherited: true };
        },
      }),
    );

    const events = await collectEvents(session.events);
    const assistantText = findEventsByType(events, "assistant.message")[0]?.text ?? "{}";
    const approvalResponses = JSON.parse(assistantText);
    const requested = findEventsByType(events, "approval.requested");
    const resolved = findEventsByType(events, "approval.resolved");

    expect(approvalRequests.map((request) => request.kind)).toEqual([
      "command_execution",
      "file_change",
      "permission",
      "user_input",
    ]);
    expect(approvalRequests[0]?.metadata?.source).toBe("codex.app-server");
    expect(approvalRequests[0]?.metadata?.thread?.id).toBe("thread_approval");
    expect(approvalRequests[0]?.metadata?.turn?.id).toBe("turn_approval");
    expect(approvalRequests[0]?.metadata?.item?.id).toBe("cmd_approval");
    expect(requested).toHaveLength(4);
    expect(resolved).toHaveLength(4);
    expect(resolved.find((event) => event.approval.kind === "file_change")?.approval).toMatchObject({
      approved: false,
      reason: "file changes require review",
    });
    expect(approvalResponses.cmd_req.decision).toBe("acceptForSession");
    expect(approvalResponses.file_req.decision).toBe("deny");
    expect(approvalResponses.file_req.reason).toBe("file changes require review");
    expect(approvalResponses.perm_req.permissions).toEqual({ Bash: true });
    expect(approvalResponses.input_req.answers).toEqual({ choice: "A" });
  }, 20_000);

  it("refuses a confined person's apply_patch outright: Codex's file-change approval names no path", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-approval-"));
    const command = join(cwd, "fake-codex-app-server.mjs");
    writeFileSync(
      command,
      `#!/usr/bin/env node
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin });
const responses = {};
const expected = ["file_req"];
const send = (message) => {
  process.stdout.write(JSON.stringify(message) + "\\n");
};
const finishIfReady = () => {
  if (!expected.every((id) => responses[id])) return;
  send({
    jsonrpc: "2.0",
    method: "item/completed",
    params: {
      item: {
        id: "msg_approval",
        type: "agentMessage",
        text: JSON.stringify(responses),
        status: "completed",
        parentItemId: "turn_approval",
      },
    },
  });
  send({
    jsonrpc: "2.0",
    method: "thread/tokenUsage/updated",
    params: { tokenUsage: { last: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 } } },
  });
  send({
    jsonrpc: "2.0",
    method: "turn/completed",
    params: { threadId: "thread_approval", turn: { id: "turn_approval", status: "completed" } },
  });
};

rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id && message.method === "mcpServerStatus/list") { process.stdout.write(JSON.stringify({ id: message.id, result: { data: [], nextCursor: null } }) + "\\n"); return; }
  if (message.id && message.method === "experimentalFeature/list") { process.stdout.write(JSON.stringify({ id: message.id, result: { data: ${REVIEWED_CODEX_FEATURES_JSON}, nextCursor: null } }) + "\\n"); return; }
  if (message.id && !message.method) {
    responses[message.id] = message.result;
    finishIfReady();
    return;
  }
  if (message.id && message.method === "initialize") {
    send({ id: message.id, result: {} });
    return;
  }
  if (message.method === "initialized") {
    return;
  }
  if (message.id && (message.method === "thread/start" || message.method === "thread/resume")) {
    send({
      id: message.id,
      result: {
        thread: { id: "thread_approval", title: "Approval thread" },
        model: "gpt-5.4",
        modelProvider: "openai",
      },
    });
    return;
  }
  if (message.id && message.method === "turn/start") {
    send({ id: message.id, result: {} });
    send({
      jsonrpc: "2.0",
      method: "thread/started",
      params: { thread: { id: "thread_approval", title: "Approval thread" } },
    });
    send({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "thread_approval", turn: { id: "turn_approval", status: "inProgress" } },
    });
    send({
      jsonrpc: "2.0",
      id: "file_req",
      method: "item/fileChange/requestApproval",
      // The shape Codex 0.174 sends (FileChangeRequestApprovalParams): no path.
      params: {
        threadId: "thread_approval",
        turnId: "turn_approval",
        itemId: "file_approval",
        reason: null,
        grantRoot: null,
        startedAtMs: 1765170000000,
      },
    });
  }
});
`,
    );
    chmodSync(command, 0o755);

    const approvalRequests: Array<Parameters<NonNullable<RuntimeStartRequest["approveRuntimeRequest"]>>[0]> = [];
    const provider = createCodexRuntimeProvider({ command, defaultModel: "gpt-5" });
    const session = provider.startSession(
      makeStartRequest(["approval"], {
        cwd,
        agentId: "main",
        env: { PATH: process.env.PATH ?? "", RAVI_CODEX_TRANSPORT: "stdio", RAVI_TURN_HELD_BELOW_AGENT: "1" },
        approveRuntimeRequest: async (request) => {
          approvalRequests.push(request);
          if (request.kind === "file_change") {
            return { approved: false, reason: "file changes require review" };
          }
          if (request.kind === "permission") {
            return { approved: true, inherited: false, permissions: { Bash: true } };
          }
          if (request.kind === "user_input") {
            return { approved: true, answers: { choice: "A" } };
          }
          return { approved: true, inherited: true };
        },
      }),
    );

    const events = await collectEvents(session.events);
    const assistantText = findEventsByType(events, "assistant.message")[0]?.text ?? "{}";
    const approvalResponses = JSON.parse(assistantText);
    // Never handed to the host's approval: nothing there could check a write with no path.
    expect(approvalRequests.map((request) => request.kind)).toEqual([]);
    expect(approvalResponses.file_req.decision).toBe("deny");
    expect(approvalResponses.file_req.reason).toContain("apply_patch");
  }, 20_000);

  it("rejects unexpected app-server dynamic tool calls without native CLI execution", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-tool-call-"));
    const command = join(cwd, "fake-codex-app-server.mjs");
    writeFileSync(
      command,
      `#!/usr/bin/env node
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin });
const send = (message) => {
  process.stdout.write(JSON.stringify(message) + "\\n");
};

let toolResponse;
const finishIfReady = () => {
  if (!toolResponse) return;
  send({
    jsonrpc: "2.0",
    method: "item/completed",
    params: {
      item: {
        id: "dyn_tool_1",
        type: "dynamicToolCall",
        tool: "tools_invoke",
        arguments: {
          name: "contacts_list",
          args: { verbose: true },
        },
        success: toolResponse.success,
        contentItems: toolResponse.contentItems,
        status: "completed",
        parentItemId: "turn_tool",
      },
    },
  });
  send({
    jsonrpc: "2.0",
    method: "item/completed",
    params: {
      item: {
        id: "msg_tool",
        type: "agentMessage",
        text: JSON.stringify(toolResponse),
        status: "completed",
        parentItemId: "turn_tool",
      },
    },
  });
  send({
    jsonrpc: "2.0",
    method: "turn/completed",
    params: { threadId: "thread_tool", turn: { id: "turn_tool", status: "completed" } },
  });
};

rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id && message.method === "mcpServerStatus/list") { process.stdout.write(JSON.stringify({ id: message.id, result: { data: [], nextCursor: null } }) + "\\n"); return; }
  if (message.id && !message.method) {
    if (message.jsonrpc !== "2.0") throw new Error("tool response must include jsonrpc 2.0");
    if (typeof message.id !== "number") throw new Error("numeric tool request ids must remain numeric");
    if (message.id !== 77) throw new Error("tool response must preserve the original numeric request id");
    if (!Array.isArray(message.result?.contentItems)) throw new Error("tool response must use contentItems");
    if (message.result?.content_items) throw new Error("tool response must not use content_items");
    toolResponse = message.result;
    finishIfReady();
    return;
  }
  if (message.id && message.method === "initialize") {
    send({ id: message.id, result: {} });
    return;
  }
  if (message.method === "initialized") {
    return;
  }
  if (message.id && (message.method === "thread/start" || message.method === "thread/resume")) {
    send({
      id: message.id,
      result: { thread: { id: "thread_tool", title: "Tool thread" }, model: "gpt-5.4", modelProvider: "openai" },
    });
    return;
  }
  if (message.id && message.method === "turn/start") {
    send({ id: message.id, result: {} });
    send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "thread_tool", title: "Tool thread" } } });
    send({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "thread_tool", turn: { id: "turn_tool", status: "inProgress" } },
    });
    send({
      jsonrpc: "2.0",
      id: 77,
      method: "item/tool/call",
      params: {
        callId: "dyn_tool_1",
        threadId: "thread_tool",
        turnId: "turn_tool",
        tool: "tools_invoke",
        arguments: {
          name: "contacts_list",
          args: { verbose: true },
        },
      },
    });
  }
});
`,
    );
    chmodSync(command, 0o755);

    const provider = createCodexRuntimeProvider({ command, defaultModel: "gpt-5" });
    const session = provider.startSession(
      makeStartRequest(["tool"], {
        cwd,
        handleRuntimeToolCall: async () => {
          throw new Error("Codex provider must not execute Ravi CLI commands through native dynamic tools.");
        },
      }),
    );

    const events = await collectEvents(session.events);
    const response = JSON.parse(findEventsByType(events, "assistant.message")[0]?.text ?? "{}");
    const toolStarted = findEventsByType(events, "tool.started");
    const toolCompleted = findEventsByType(events, "tool.completed");

    expect(toolStarted[0]?.toolUse).toEqual({
      id: "dyn_tool_1",
      name: "contacts_list",
      input: {
        name: "contacts_list",
        args: { verbose: true },
      },
    });
    expect(toolStarted[0]?.metadata?.item?.type).toBe("dynamic_tool_call");
    expect(toolCompleted[0]?.toolUseId).toBe("dyn_tool_1");
    expect(toolCompleted[0]?.toolName).toBe("contacts_list");
    expect(toolCompleted[0]?.content).toEqual([{ type: "inputText", text: CODEX_DYNAMIC_TOOL_DISABLED_TEXT }]);
    expect(toolCompleted[0]?.isError).toBe(true);
    expect(response).toEqual({
      success: true,
      contentItems: [{ type: "inputText", text: CODEX_DYNAMIC_TOOL_DISABLED_TEXT }],
    });
  }, 20_000);

  it("emits synthetic tool completion immediately so the agent never hangs when codex's item/completed never arrives", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-tool-call-no-complete-"));
    const command = join(cwd, "fake-codex-app-server.mjs");
    writeFileSync(
      command,
      `#!/usr/bin/env node
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin });
const send = (message) => {
  process.stdout.write(JSON.stringify(message) + "\\n");
};

let toolResponse;
const finishIfReady = () => {
  if (!toolResponse) return;
  send({
    jsonrpc: "2.0",
    method: "item/completed",
    params: {
      item: {
        id: "msg_tool_no_complete",
        type: "agentMessage",
        text: JSON.stringify(toolResponse),
        status: "completed",
        parentItemId: "turn_tool_no_complete",
      },
    },
  });
  send({
    jsonrpc: "2.0",
    method: "turn/completed",
    params: { threadId: "thread_tool_no_complete", turn: { id: "turn_tool_no_complete", status: "completed" } },
  });
};

rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id && message.method === "mcpServerStatus/list") { process.stdout.write(JSON.stringify({ id: message.id, result: { data: [], nextCursor: null } }) + "\\n"); return; }
  if (message.id && !message.method) {
    toolResponse = message.result;
    finishIfReady();
    return;
  }
  if (message.id && message.method === "initialize") {
    send({ id: message.id, result: {} });
    return;
  }
  if (message.method === "initialized") {
    return;
  }
  if (message.id && (message.method === "thread/start" || message.method === "thread/resume")) {
    send({
      id: message.id,
      result: {
        thread: { id: "thread_tool_no_complete", title: "Tool thread without completion" },
        model: "gpt-5.4",
        modelProvider: "openai",
      },
    });
    return;
  }
  if (message.id && message.method === "turn/start") {
    send({ id: message.id, result: {} });
    send({
      jsonrpc: "2.0",
      method: "thread/started",
      params: { thread: { id: "thread_tool_no_complete", title: "Tool thread without completion" } },
    });
    send({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "thread_tool_no_complete", turn: { id: "turn_tool_no_complete", status: "inProgress" } },
    });
    send({
      jsonrpc: "2.0",
      id: "tool_req_no_complete",
      method: "item/tool/call",
      params: {
        callId: "dyn_tool_no_complete_1",
        threadId: "thread_tool_no_complete",
        turnId: "turn_tool_no_complete",
        tool: "tools_list",
        arguments: { verbose: false },
      },
    });
  }
});
`,
    );
    chmodSync(command, 0o755);

    const provider = createCodexRuntimeProvider({ command, defaultModel: "gpt-5" });
    const session = provider.startSession(
      makeStartRequest(["tool"], {
        cwd,
        handleRuntimeToolCall: async () => {
          throw new Error("Codex provider must not execute Ravi CLI commands through native dynamic tools.");
        },
      }),
    );

    const events = await collectEvents(session.events);
    const response = JSON.parse(findEventsByType(events, "assistant.message")[0]?.text ?? "{}");
    const toolStarted = findEventsByType(events, "tool.started");
    const toolCompleted = findEventsByType(events, "tool.completed");

    expect(toolStarted[0]?.toolUse).toEqual({
      id: "dyn_tool_no_complete_1",
      name: "tools_list",
      input: { verbose: false },
    });
    // Synthetic tool.completed must fire even when codex never emits item/completed
    // for the dynamic_tool_call item — otherwise codex's `could not find callback`
    // race leaves the agent stuck on a dangling tool.started forever.
    expect(toolCompleted).toHaveLength(1);
    expect(toolCompleted[0]?.toolUseId).toBe("dyn_tool_no_complete_1");
    expect(toolCompleted[0]?.isError).toBe(true);
    expect(response).toEqual({
      success: true,
      contentItems: [{ type: "inputText", text: CODEX_DYNAMIC_TOOL_DISABLED_TEXT }],
    });
  }, 20_000);

  it("answers unexpected app-server dynamic tool calls with protocol success and semantic failure", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-tool-call-fail-"));
    const command = join(cwd, "fake-codex-app-server.mjs");
    writeFileSync(
      command,
      `#!/usr/bin/env node
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin });
const send = (message) => {
  process.stdout.write(JSON.stringify(message) + "\\n");
};

let toolResponse;
const finishIfReady = () => {
  if (!toolResponse) return;
  send({
    jsonrpc: "2.0",
    method: "item/completed",
    params: {
      item: {
        id: "dyn_tool_fail_1",
        type: "dynamicToolCall",
        tool: "tasks_list",
        arguments: { last: "10" },
        success: toolResponse.success,
        contentItems: toolResponse.contentItems,
        status: "completed",
        parentItemId: "turn_tool_fail",
      },
    },
  });
  send({
    jsonrpc: "2.0",
    method: "item/completed",
    params: {
      item: {
        id: "msg_tool_fail",
        type: "agentMessage",
        text: JSON.stringify(toolResponse),
        status: "completed",
        parentItemId: "turn_tool_fail",
      },
    },
  });
  send({
    jsonrpc: "2.0",
    method: "turn/completed",
    params: { threadId: "thread_tool_fail", turn: { id: "turn_tool_fail", status: "completed" } },
  });
};

rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id && message.method === "mcpServerStatus/list") { process.stdout.write(JSON.stringify({ id: message.id, result: { data: [], nextCursor: null } }) + "\\n"); return; }
  if (message.id && !message.method) {
    if (message.id === "tool_req_fail") {
      if (message.jsonrpc !== "2.0") throw new Error("tool response must include jsonrpc 2.0");
      if (message.result?.success !== true) throw new Error("failed tool responses must stay protocol-successful");
      if (!Array.isArray(message.result?.contentItems)) throw new Error("tool response must use contentItems");
    }
    toolResponse = message.result;
    finishIfReady();
    return;
  }
  if (message.id && message.method === "initialize") {
    send({ id: message.id, result: {} });
    return;
  }
  if (message.method === "initialized") {
    return;
  }
  if (message.id && (message.method === "thread/start" || message.method === "thread/resume")) {
    send({
      id: message.id,
      result: { thread: { id: "thread_tool_fail", title: "Tool fail thread" }, model: "gpt-5.4", modelProvider: "openai" },
    });
    return;
  }
  if (message.id && message.method === "turn/start") {
    send({ id: message.id, result: {} });
    send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "thread_tool_fail", title: "Tool fail thread" } } });
    send({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "thread_tool_fail", turn: { id: "turn_tool_fail", status: "inProgress" } },
    });
    send({
      jsonrpc: "2.0",
      id: "tool_req_fail",
      method: "item/tool/call",
      params: {
        callId: "dyn_tool_fail_1",
        threadId: "thread_tool_fail",
        turnId: "turn_tool_fail",
        tool: "tasks_list",
        arguments: { last: "10" },
      },
    });
  }
});
`,
    );
    chmodSync(command, 0o755);

    const provider = createCodexRuntimeProvider({ command, defaultModel: "gpt-5" });
    const session = provider.startSession(
      makeStartRequest(["tool"], {
        cwd,
        handleRuntimeToolCall: async () => {
          throw new Error("Codex provider must not execute Ravi CLI commands through native dynamic tools.");
        },
      }),
    );

    const events = await collectEvents(session.events);
    const response = JSON.parse(findEventsByType(events, "assistant.message")[0]?.text ?? "{}");
    const toolCompleted = findEventsByType(events, "tool.completed");

    expect(toolCompleted[0]?.toolUseId).toBe("dyn_tool_fail_1");
    expect(toolCompleted[0]?.toolName).toBe("tasks_list");
    expect(toolCompleted[0]?.content).toEqual([{ type: "inputText", text: CODEX_DYNAMIC_TOOL_DISABLED_TEXT }]);
    expect(toolCompleted[0]?.isError).toBe(true);
    expect(response).toEqual({
      success: true,
      contentItems: [{ type: "inputText", text: CODEX_DYNAMIC_TOOL_DISABLED_TEXT }],
    });
  }, 20_000);

  it("denies app-server command approvals when no runtime approval handler is available", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-approval-deny-"));
    const command = join(cwd, "fake-codex-app-server.mjs");
    writeFileSync(
      command,
      `#!/usr/bin/env node
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin });
const send = (message) => {
  process.stdout.write(JSON.stringify(message) + "\\n");
};

rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id && message.method === "mcpServerStatus/list") { process.stdout.write(JSON.stringify({ id: message.id, result: { data: [], nextCursor: null } }) + "\\n"); return; }
  if (message.id && !message.method) {
    send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: {
          id: "msg_deny",
          type: "agentMessage",
          text: JSON.stringify(message.result),
          status: "completed",
          parentItemId: "turn_deny",
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "thread_deny", turn: { id: "turn_deny", status: "completed" } },
    });
    return;
  }
  if (message.id && message.method === "initialize") {
    send({ id: message.id, result: {} });
    return;
  }
  if (message.method === "initialized") {
    return;
  }
  if (message.id && (message.method === "thread/start" || message.method === "thread/resume")) {
    send({ id: message.id, result: { thread: { id: "thread_deny" }, model: "gpt-5", modelProvider: "openai" } });
    return;
  }
  if (message.id && message.method === "turn/start") {
    send({ id: message.id, result: {} });
    send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "thread_deny" } } });
    send({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "thread_deny", turn: { id: "turn_deny", status: "inProgress" } },
    });
    send({
      jsonrpc: "2.0",
      id: "cmd_deny_req",
      method: "item/commandExecution/requestApproval",
      params: { command: "pwd", item: { id: "cmd_deny", type: "commandExecution", command: "pwd" } },
    });
  }
});
`,
    );
    chmodSync(command, 0o755);

    const provider = createCodexRuntimeProvider({ command, defaultModel: "gpt-5" });
    const session = provider.startSession(makeStartRequest(["deny"], { cwd }));

    const events = await collectEvents(session.events);
    const response = JSON.parse(findEventsByType(events, "assistant.message")[0]?.text ?? "{}");

    expect(response.decision).toBe("deny");
    expect(response.reason).toContain("No Ravi approval handler");
    expect(findEventsByType(events, "approval.resolved")[0]?.approval.approved).toBe(false);
  }, 20_000);

  it("emits turn.interrupted and continues with the next turn", async () => {
    let rejectInterruptedTurn: ((error: Error) => void) | undefined;
    const { calls, transport } = createMockTransport([
      () => {
        const interruptedPromise = new Promise<never>((_, reject) => {
          rejectInterruptedTurn = reject;
        });
        return {
          events: (async function* () {
            yield { type: "thread.started", thread_id: "thread_interrupt" };
            yield { type: "turn.started" };
            yield { type: "item.completed", item: { id: "item_partial", type: "agent_message", text: "partial" } };
            await interruptedPromise;
          })(),
          interrupt: () => {
            rejectInterruptedTurn?.(Object.assign(new Error("Aborted"), { name: "AbortError" }));
          },
        };
      },
      () => ({
        events: (async function* () {
          yield { type: "thread.started", thread_id: "thread_2" };
          yield { type: "turn.started" };
          yield { type: "item.completed", item: { id: "item_1", type: "agent_message", text: "second turn done" } };
          yield { type: "turn.completed", usage: { input_tokens: 4, cached_input_tokens: 0, output_tokens: 2 } };
        })(),
      }),
    ]);

    const provider = createCodexRuntimeProvider({ transport: transport as any, defaultModel: "gpt-5" });
    const session = provider.startSession(makeStartRequest(["first", "second"]));

    const seen: RuntimeEvent[] = [];
    let interrupted = false;

    for await (const event of session.events) {
      seen.push(event);
      if (!interrupted && event.type === "assistant.message") {
        interrupted = true;
        await session.interrupt();
      }
    }

    const interruptions = findEventsByType(seen, "turn.interrupted");
    const completions = findEventsByType(seen, "turn.complete");
    const assistantMessages = findEventsByType(seen, "assistant.message").map((event) => event.text);

    expect(interrupted).toBe(true);
    expect(interruptions).toHaveLength(1);
    expect(completions).toHaveLength(1);
    expect(completions[0]?.providerSessionId).toBe("thread_2");
    expect(assistantMessages).toContain("partial");
    expect(assistantMessages).toContain("second turn done");
    expect(calls[0]?.resume).toBeUndefined();
    // The interrupted turn's thread is the session's own once Codex named it: the next turn goes back to it.
    expect(calls[1]?.resume).toBe("thread_interrupt");
  });

  it("maps failed CLI turns into turn.failed", async () => {
    const { transport } = createMockTransport([
      () => ({
        events: (async function* () {
          yield { type: "thread.started", thread_id: "thread_failed" };
          yield { type: "turn.started" };
          yield { type: "error", message: "bad model" };
          yield { type: "turn.failed", error: { message: "bad model" } };
        })(),
        result: Promise.resolve({
          exitCode: 1,
          signal: null,
          stderr: "",
        }),
      }),
    ]);

    const provider = createCodexRuntimeProvider({ transport: transport as any, defaultModel: "gpt-5" });
    const session = provider.startSession(makeStartRequest(["fail this"]));

    const events = await collectEvents(session.events);
    const failures = findEventsByType(events, "turn.failed");

    expect(failures).toHaveLength(1);
    expect(failures[0]?.error).toContain("bad model");
    expect(failures[0]?.recoverable).toBe(true);
  });
});

describe("Codex automatic goal continuation", () => {
  for (const ending of [
    "complete",
    "paused",
    "blocked",
    "budgetLimited",
    "usageLimited",
    "cleared",
    "interrupted",
    "failed",
  ] as const) {
    it(`keeps successor events attached until the goal is ${ending}`, async () => {
      const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-goal-"));
      const command = join(cwd, "fake-codex-app-server.mjs");
      const requestsPath = join(cwd, "requests.jsonl");
      writeFileSync(
        command,
        `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const event = (method, params) => send({method, params: {threadId:"thread_goal", ...params}});
const goal = (status) => event("thread/goal/updated", {turnId:"turn_first",goal:{objective:"Fixture goal",status,tokenBudget:null,tokensUsed:12,timeUsedSeconds:3,createdAt:1,updatedAt:2}});
createInterface({input:process.stdin}).on("line", (line) => {
 const m = JSON.parse(line);
 if (m.id && m.method === "mcpServerStatus/list") { process.stdout.write(JSON.stringify({ id: m.id, result: { data: [], nextCursor: null } }) + "\\n"); return; }
 if (m.method === "initialize") send({id:m.id,result:{}});
 if (m.method === "thread/start") send({id:m.id,result:{thread:{id:"thread_goal"}}});
 if (m.method !== "turn/start") return;
 appendFileSync(${JSON.stringify(requestsPath)}, m.method + "\\n");
 send({id:m.id,result:{turn:{id:"turn_first",status:"inProgress",items:[]}}});
 goal("active");
 event("thread/tokenUsage/updated", {turnId:"turn_first",tokenUsage:{last:{inputTokens:10,outputTokens:2,cachedInputTokens:3}}});
 event("turn/completed", {turn:{id:"turn_first",status:"completed",items:[]}});
 // Delayed successor: a completed physical turn must not close the consumer.
 setTimeout(() => {
   event("turn/started", {threadId:"thread_child",turn:{id:"child_turn",status:"inProgress",items:[]}});
   event("item/completed", {threadId:"thread_child",turnId:"child_turn",item:{id:"child_message",type:"agentMessage",text:"must not leak"}});
   event("turn/started", {turn:{id:"turn_next",status:"inProgress",items:[]}});
   // Late predecessor notifications must not complete or contaminate the successor.
   event("turn/completed", {turn:{id:"turn_first",status:"completed",items:[]}});
   event("item/completed", {turnId:"turn_next",item:{id:"tool_next",type:"commandExecution",command:"echo ok",status:"completed",aggregatedOutput:"ok",exitCode:0}});
   event("item/completed", {turnId:"turn_next",item:{id:"message_next",type:"agentMessage",text:"successor received"}});
   event("thread/tokenUsage/updated", {turnId:"turn_next",tokenUsage:{last:{inputTokens:20,outputTokens:4,cachedInputTokens:5}}});
   const ending = ${JSON.stringify(ending)};
   if (ending === "complete") goal("complete");
   event("turn/completed", {turn:{id:"turn_next",status:ending === "interrupted" ? "interrupted" : ending === "failed" ? "failed" : "completed",items:[],error:{message:"fixture failure"}}});
   // A paused goal between physical turns releases the logical delivery too.
   if (!["complete", "interrupted", "failed"].includes(ending)) setTimeout(() => ending === "cleared" ? event("thread/goal/cleared", {}) : goal(ending), 25);
 }, 30);
});
`,
      );
      chmodSync(command, 0o755);
      const session = createCodexRuntimeProvider({ command }).startSession(makeStartRequest(["work"], { cwd }));
      const events = await collectEvents(session.events);
      expect(readFileSync(requestsPath, "utf8").trim().split("\n")).toEqual(["turn/start"]);
      expect(findEventsByType(events, "turn.started").map((event) => event.turn.id)).toEqual([
        "turn_first",
        "turn_next",
      ]);
      expect(findEventsByType(events, "tool.completed")).toHaveLength(1);
      expect(findEventsByType(events, "assistant.message").map((event) => event.text)).toEqual(["successor received"]);
      const terminals = events.filter((event) =>
        ["turn.complete", "turn.failed", "turn.interrupted"].includes(event.type),
      );
      expect(terminals).toHaveLength(1);
      expect(terminals[0]?.type).toBe(
        ending === "failed" ? "turn.failed" : ending === "interrupted" ? "turn.interrupted" : "turn.complete",
      );
      const terminal = terminals[0];
      if (
        terminal?.type === "turn.complete" ||
        terminal?.type === "turn.failed" ||
        terminal?.type === "turn.interrupted"
      ) {
        expect(terminal.usage).toMatchObject({ inputTokens: 22, outputTokens: 6, cacheReadTokens: 8 });
      }
    }, 20_000);
  }

  it("binds resumed goal notifications to the accepted input turn before consuming them", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-goal-resume-"));
    const command = join(cwd, "fake-codex-app-server.mjs");
    writeFileSync(
      command,
      `#!/usr/bin/env node
import {createInterface} from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const event = (method, params) => send({method,params:{threadId:"thread_resumed",...params}});
createInterface({input:process.stdin}).on("line", line => {
 const m = JSON.parse(line);
 if (m.id && m.method === "mcpServerStatus/list") { process.stdout.write(JSON.stringify({ id: m.id, result: { data: [], nextCursor: null } }) + "\\n"); return; }
 if(m.method === "initialize") send({id:m.id,result:{}});
 if(m.method === "thread/resume") {
   send({id:m.id,result:{thread:{id:"thread_resumed",turns:[]}}});
   event("turn/started",{turn:{id:"resume_auto",status:"inProgress",items:[]}});
 }
 if(m.method === "thread/goal/get") send({id:m.id,result:{goal:{objective:"Fixture goal",status:"active",tokenBudget:null,tokensUsed:12,timeUsedSeconds:3,createdAt:1,updatedAt:2}}});
 if(m.method === "turn/start") {
   event("turn/completed",{turn:{id:"resume_auto",status:"interrupted",items:[]}});
   send({id:m.id,result:{turn:{id:"accepted",status:"inProgress",items:[]}}});
   event("turn/completed",{turn:{id:"accepted",status:"completed",items:[]}});
   setTimeout(() => {
     event("turn/started",{turn:{id:"successor",status:"inProgress",items:[]}});
     event("item/completed",{turnId:"successor",item:{id:"answer",type:"agentMessage",text:"resumed goal continued"}});
     event("thread/goal/updated",{goal:{objective:"Fixture goal",status:"complete",tokenBudget:null,tokensUsed:24,timeUsedSeconds:6,createdAt:1,updatedAt:3}});
     event("turn/completed",{turn:{id:"successor",status:"completed",items:[]}});
   },30);
 }
});
`,
    );
    chmodSync(command, 0o755);
    const session = createCodexRuntimeProvider({ command }).startSession(
      makeStartRequest(["continue"], {
        cwd,
        resume: "thread_resumed",
      }),
    );
    const events = await collectEvents(session.events);
    expect(findEventsByType(events, "turn.started").map((event) => event.turn.id)).toEqual(["accepted", "successor"]);
    expect(findEventsByType(events, "assistant.message").map((event) => event.text)).toEqual([
      "resumed goal continued",
    ]);
    expect(findEventsByType(events, "turn.complete")).toHaveLength(1);
    expect(findEventsByType(events, "turn.interrupted")).toHaveLength(0);
  }, 20_000);
});

describe("Codex app-server token accounting", () => {
  it("sums every model call in a turn and keeps cached input out of inputTokens", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-usage-"));
    const command = join(cwd, "fake-codex-app-server.mjs");
    writeFileSync(
      command,
      `#!/usr/bin/env node
import { createInterface } from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const event = (method, params) => send({method, params: {threadId:"thread_usage", turnId:"turn_usage", ...params}});
const usage = (last, total) => event("thread/tokenUsage/updated", {tokenUsage:{last, total}});
createInterface({input:process.stdin}).on("line", (line) => {
 const m = JSON.parse(line);
 if (m.id && m.method === "mcpServerStatus/list") { process.stdout.write(JSON.stringify({ id: m.id, result: { data: [], nextCursor: null } }) + "\\n"); return; }
 if (m.method === "initialize") send({id:m.id,result:{}});
 if (m.method === "thread/start") send({id:m.id,result:{thread:{id:"thread_usage"}}});
 if (m.method !== "turn/start") return;
 send({id:m.id,result:{turn:{id:"turn_usage",status:"inProgress",items:[]}}});
 // Model call 1 asks for a tool.
 usage({inputTokens:100,cachedInputTokens:40,outputTokens:10}, {inputTokens:100,cachedInputTokens:40,outputTokens:10});
 // A repeated notification with an unchanged total reports no new call.
 usage({inputTokens:100,cachedInputTokens:40,outputTokens:10}, {inputTokens:100,cachedInputTokens:40,outputTokens:10});
 event("item/completed", {item:{id:"tool_1",type:"commandExecution",command:"echo ok",status:"completed",aggregatedOutput:"ok",exitCode:0}});
 // Model call 2 answers after the tool result.
 usage({inputTokens:150,cachedInputTokens:90,outputTokens:20}, {inputTokens:250,cachedInputTokens:130,outputTokens:30});
 event("item/completed", {item:{id:"answer",type:"agentMessage",text:"done"}});
 event("turn/completed", {turn:{id:"turn_usage",status:"completed",items:[]}});
});
`,
    );
    chmodSync(command, 0o755);
    const session = createCodexRuntimeProvider({ command }).startSession(makeStartRequest(["work"], { cwd }));
    const events = await collectEvents(session.events);
    const completions = findEventsByType(events, "turn.complete");
    expect(completions).toHaveLength(1);
    expect(completions[0]?.usage).toEqual({
      inputTokens: 120,
      outputTokens: 30,
      cacheReadTokens: 130,
      cacheCreationTokens: 0,
    });
  }, 20_000);
});

describe("Codex thread security (Knowledge parity)", () => {
  it("restricts chat-only and no-exec explicit-only agents and nobody else", () => {
    expect(isCodexRestrictedRuntimeProfile({ profile: "chat-only" })).toBe(true);
    expect(isCodexRestrictedRuntimeProfile({ profile: "explicit-only" })).toBe(true);
    expect(
      isCodexRestrictedRuntimeProfile({
        profile: "explicit-only",
        capabilities: ["read:knowledge:*", "mutate:knowledge:remember"],
      }),
    ).toBe(true);
    expect(isCodexRestrictedRuntimeProfile({ profile: "explicit-only", capabilities: ["use:tool:Bash"] })).toBe(false);
    expect(
      isCodexRestrictedRuntimeProfile({
        profile: "explicit-only",
        capabilities: [{ permission: "execute", objectType: "group", objectId: "knowledge" }],
      }),
    ).toBe(false);
    expect(isCodexRestrictedRuntimeProfile({ profile: "full-access" })).toBe(false);
    expect(isCodexRestrictedRuntimeProfile({ profile: "bootstrap" })).toBe(false);
    expect(isCodexRestrictedRuntimeProfile(null)).toBe(false);
  });

  it("builds a read-only thread without web_search or view_image for restricted agents", () => {
    expect(buildCodexThreadSecurity({ profile: "chat-only" })).toEqual({
      sandbox: "read-only",
      config: { "tools.web_search": false, web_search: "disabled", "tools.view_image": false },
      restricted: true,
    });
    expect(buildCodexThreadSecurity({ profile: "full-access" })).toEqual({
      sandbox: "danger-full-access",
      config: {},
      restricted: false,
    });
  });

  it("switches view_image off for a confined person whatever sandbox the agent picks", () => {
    // view_image opens any path the agent's user can read without asking the host.
    const confined = confinedCodexToolConfig({ RAVI_TURN_HELD_BELOW_AGENT: "1" });
    expect(confined["tools.view_image"]).toBe(false);
    for (const feature of [
      "goals",
      "memories",
      "multi_agent",
      "plugins",
      "apps",
      "in_app_local_automation",
      "computer_use",
      "config_tools",
      "defer_environment_context",
      "guardian_audio_transcription",
      "mcp_refresh_reason_telemetry",
      "model_catalog_lookup",
      "pets",
      "pets_creation",
      "tui_dots",
    ]) {
      expect(confined[`features.${feature}`], feature).toBe(false);
    }
    // The hooks Ravi itself relies on stay on.
    expect(confined["features.hooks"]).toBeUndefined();
    expect(confinedCodexToolConfig({})).toEqual({});
    expect(confinedCodexToolConfig(undefined)).toEqual({});
  });

  it("runs a contact turn in the agent's own sandbox unless the agent sets contactSandbox restricted", () => {
    const held = { RAVI_TURN_HELD_BELOW_AGENT: "1" };
    const legacyAgent = () => ({
      defaults: { runtimePermissions: { profile: "full-access", contactSandbox: "agent" } },
    });
    const plain = () => ({ defaults: { runtimePermissions: { profile: "full-access" } } });
    const noDefaults = () => ({ defaults: null });
    const restricted = () => ({
      defaults: { runtimePermissions: { profile: "full-access", contactSandbox: "restricted" } },
    });
    // Not a contact turn: never the contact sandbox.
    expect(resolveCodexHeldBelowAgent({}, "cassia", restricted)).toBe(false);
    expect(resolveCodexHeldBelowAgent(undefined, "cassia", restricted)).toBe(false);
    // Default: a contact turn (a chat grant included) runs in the agent's own sandbox. Nothing stored
    // or the legacy "agent" value never turns the contact sandbox on.
    expect(resolveCodexHeldBelowAgent(held, "dev", plain)).toBe(false);
    expect(resolveCodexHeldBelowAgent(held, "dev", noDefaults)).toBe(false);
    expect(resolveCodexHeldBelowAgent(held, "cassia", legacyAgent)).toBe(false);
    // A stored value nobody understands fails closed: the only key that turns a protection on keeps it.
    expect(
      resolveCodexHeldBelowAgent(held, "x", () => ({ defaults: { runtimePermissions: { contactSandbox: "yes" } } })),
    ).toBe(true);
    expect(
      resolveCodexHeldBelowAgent(held, "x", () => ({ defaults: { runtimePermissions: { contactSandbox: "" } } })),
    ).toBe(false);
    expect(resolveCodexTurnSandbox(resolveCodexThreadSecurity("dev", plain), false)).toBe("danger-full-access");
    // Only an explicit "restricted" keeps the contact turn in the read-only contact sandbox.
    expect(resolveCodexHeldBelowAgent(held, "nba", restricted)).toBe(true);
    expect(resolveCodexTurnSandbox(resolveCodexThreadSecurity("nba", restricted), true)).toBe("read-only");
    // Fail closed: no agent id, no agent row, or a read that keeps failing keeps the contact sandbox.
    expect(resolveCodexHeldBelowAgent(held, undefined, plain)).toBe(true);
    expect(resolveCodexHeldBelowAgent(held, "missing", () => null)).toBe(true);
    expect(
      resolveCodexHeldBelowAgent(held, "cassia", () => {
        throw new Error("db locked");
      }),
    ).toBe(true);
  });

  it("reads the profile from the agent and fails closed when the read throws", () => {
    const chatOnly = () => ({ defaults: { runtimePermissions: { profile: "chat-only" } } });
    expect(resolveCodexThreadSecurity("reception", chatOnly).sandbox).toBe("read-only");
    expect(resolveCodexThreadSecurity("dev", () => ({ defaults: null })).sandbox).toBe("danger-full-access");
    expect(resolveCodexThreadSecurity("missing", () => null).sandbox).toBe("danger-full-access");
    expect(resolveCodexThreadSecurity(undefined, chatOnly).sandbox).toBe("danger-full-access");
    expect(
      resolveCodexThreadSecurity("broken", () => {
        throw new Error("db locked");
      }).sandbox,
    ).toBe("read-only");
  });

  it("retries a failed agent read once before failing closed", () => {
    let calls = 0;
    const flaky = () => {
      calls += 1;
      if (calls === 1) throw new Error("database is locked");
      return { defaults: { runtimePermissions: { profile: "full-access" } } };
    };
    expect(resolveCodexThreadSecurity("dev", flaky).sandbox).toBe("danger-full-access");
    expect(calls).toBe(2);
  });

  it("keeps the bypass flag on codex exec when no agent is restricted (the fixture covers restricted agents)", () => {
    expect(buildCodexExecArgs(undefined, "gpt-5", undefined)).toContain("--dangerously-bypass-approvals-and-sandbox");
    const resumed = buildCodexExecArgs("thread_1", "gpt-5", "high");
    expect(resumed.slice(0, 2)).toEqual(["exec", "resume"]);
    expect(resumed.slice(-2)).toEqual(["thread_1", "-"]);
  });

  it("sends the restricted sandbox and config at thread/start for a chat-only agent", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-security-"));
    const command = join(cwd, "fake-codex-app-server.mjs");
    const requestsPath = join(cwd, "requests.jsonl");
    writeFileSync(
      command,
      `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id && message.method === "mcpServerStatus/list") { process.stdout.write(JSON.stringify({ id: message.id, result: { data: [], nextCursor: null } }) + "\\n"); return; }
  if (message.id && message.method === "initialize") return send({ id: message.id, result: {} });
  if (message.method === "initialized") return;
  if (message.id && message.method === "thread/start") {
    appendFileSync(${JSON.stringify(requestsPath)}, JSON.stringify(message.params) + "\\n");
    return send({ id: message.id, result: { thread: { id: "thread_sec" }, model: "gpt-5", modelProvider: "openai" } });
  }
  if (message.id && message.method === "turn/start") {
    send({ id: message.id, result: {} });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "thread_sec", turn: { id: "t", status: "inProgress" } } });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thread_sec", turn: { id: "t", status: "completed" } } });
  }
});
`,
    );
    chmodSync(command, 0o755);
    const { createIsolatedRaviState, cleanupIsolatedRaviState } = await import("../test/ravi-state.js");
    const { dbCreateAgent, dbUpdateAgent } = await import("../router/router-db.js");
    const stateDir = await createIsolatedRaviState("ravi-codex-security-");
    try {
      dbCreateAgent({ id: "reception", cwd });
      dbUpdateAgent("reception", { defaults: { runtimePermissions: { profile: "chat-only" } } });
      const session = createCodexRuntimeProvider({ command, defaultModel: "gpt-5" }).startSession(
        makeStartRequest(["hi"], { cwd, agentId: "reception" }),
      );
      await collectEvents(session.events);
      const params = JSON.parse(readFileSync(requestsPath, "utf8").trim().split("\n")[0] ?? "{}");
      expect(params.sandbox).toBe("read-only");
      expect(params.approvalPolicy).toBe("never");
      expect(params.config).toMatchObject({
        "tools.web_search": false,
        web_search: "disabled",
        "tools.view_image": false,
      });
    } finally {
      await cleanupIsolatedRaviState(stateDir);
    }
  }, 20_000);
});

describe("Codex native capacity admission failures", () => {
  it.each([
    { mode: "rpc", expectedProof: true },
    { mode: "full", expectedProof: true },
    { mode: "readback", expectedProof: true },
    { mode: "inputOnly", expectedProof: true },
    { mode: "changedInput", expectedProof: false },
    { mode: "extraInput", expectedProof: false },
    { mode: "nonempty", expectedProof: false },
    { mode: "unavailable", expectedProof: false },
    { mode: "ordinary400", expectedProof: false },
  ])(
    "preserves structured errors and proves pre-execution rejection: $mode",
    async ({ mode, expectedProof }) => {
      const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-capacity-"));
      const command = join(cwd, "fake-capacity.mjs");
      const readbackSecret = ["fixture", "readback", "credential"].join("-");
      writeFileSync(
        command,
        `#!/usr/bin/env node
import { createInterface } from "node:readline";
const mode = ${JSON.stringify(mode)};
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const error = {message: "Selected model is at capacity. Please try a different model.",
  codexErrorInfo: {httpConnectionFailed: {httpStatusCode: mode === "ordinary400" ? 400 : 503}},
  headers: {"Retry-After": "4"}};
createInterface({input: process.stdin}).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id && message.method === "mcpServerStatus/list") { process.stdout.write(JSON.stringify({ id: message.id, result: { data: [], nextCursor: null } }) + "\\n"); return; }
  if (message.method === "initialize") send({id:message.id,result:{}});
  if (message.method === "thread/start") send({id:message.id,result:{thread:{id:"thread_capacity"}}});
  if (message.method === "turn/start") {
    if (mode === "rpc") return send({id:message.id,error:{code:-32000,message:error.message,data:error}});
    send({id:message.id,result:{turn:{id:"turn_capacity",status:"inProgress",items:[]}}});
    send({method:"error",params:{threadId:"thread_capacity",turnId:"turn_capacity",error,willRetry:false}});
    send({method:"turn/completed",params:{threadId:"thread_capacity",turn:{id:"turn_capacity",status:"failed",
      error,items:[],itemsView:mode === "full" ? "full" : "notLoaded"}}});
  }
  if (message.method === "thread/read") {
    if (mode === "unavailable") return send({id:message.id,error:{code:-32601,message:${JSON.stringify(`readback unavailable token=${readbackSecret}`)}}});
    send({id:message.id,result:{thread:{id:"thread_capacity",turns:[{id:"turn_capacity",status:"failed",itemsView:"full",
      items:mode === "nonempty" ? [{type:"commandExecution",id:"tool_one"}] :
        ["inputOnly", "changedInput", "extraInput"].includes(mode) ?
          [{type:"userMessage",id:"user_one",content:[{type:"text",text:mode === "changedInput" ? "changed" : "run"}]},
           ...(mode === "extraInput" ? [{type:"userMessage",id:"user_two",content:[{type:"text",text:"steer"}]}] : [])] : []}]}}});
  }
});
`,
      );
      chmodSync(command, 0o755);
      const provider = createCodexRuntimeProvider({ command, syncSkills: () => [] });
      const debug = mode === "unavailable" ? spyOn(Object.getPrototypeOf(logger), "debug") : undefined;
      try {
        const events = await collectEvents(provider.startSession(makeStartRequest(["run"], { cwd })).events);
        const failures = findEventsByType(events, "turn.failed");
        expect(failures).toHaveLength(1);
        expect(failures[0]?.error).toBe("Selected model is at capacity. Please try a different model.");
        expect(failures[0]?.rawEvent).toMatchObject({
          status: mode === "ordinary400" ? 400 : 503,
          headers: { "retry-after": "4" },
        });
        expect(failures[0]?.preExecutionRejected === true).toBe(expectedProof);
        expect(failures[0]?.providerSessionId).toBe("thread_capacity");
        expect(failures[0]?.session?.displayId).toBe("thread_capacity");
        if (debug) {
          expect(debug).toHaveBeenCalledWith("Codex capacity readback unavailable; replay remains unproven", {
            cause: expect.stringContaining("readback unavailable"),
            context: { provider: "codex", operation: "thread/read" },
          });
          expect(JSON.stringify(debug.mock.calls)).not.toContain(readbackSecret);
        }
      } finally {
        debug?.mockRestore();
      }
    },
    20_000,
  );

  it("preserves a newly created thread across failure and the next attempt", async () => {
    const mock = createMockTransport([
      () => ({
        events: (async function* () {
          yield { type: "thread.started", thread_id: "thread_first_failed" };
          yield { type: "turn.failed", error: { message: "busy" }, status: 503 };
        })(),
      }),
      () => ({
        events: (async function* () {
          yield { type: "turn.completed", usage: {} };
        })(),
      }),
    ]);
    const provider = createCodexRuntimeProvider({ transport: mock.transport as any, syncSkills: () => [] });
    const events = await collectEvents(provider.startSession(makeStartRequest(["first", "retry"])).events);
    expect(mock.calls[1]?.resume).toBe("thread_first_failed");
    expect(findEventsByType(events, "turn.failed")[0]?.providerSessionId).toBe("thread_first_failed");
  });
});

describe("Codex rejected RPC transport lifecycle", () => {
  it.each(["initialize", "thread/start", "thread/resume", "turn/start"])(
    "reinitializes after rejected %s without losing the terminal failure",
    async (rejectedMethod) => {
      const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-bootstrap-rejection-"));
      const command = join(cwd, "fake-bootstrap.mjs");
      const marker = join(cwd, "rejected");
      const initialized = join(cwd, "initializations.jsonl");
      writeFileSync(
        command,
        `#!/usr/bin/env node
import { createInterface } from "node:readline";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
const rejectedMethod = ${JSON.stringify(rejectedMethod)};
const marker = ${JSON.stringify(marker)};
const initialized = ${JSON.stringify(initialized)};
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id && message.method === "mcpServerStatus/list") { process.stdout.write(JSON.stringify({ id: message.id, result: { data: [], nextCursor: null } }) + "\\n"); return; }
  if (message.method === "initialize") appendFileSync(initialized, JSON.stringify(process.pid) + "\\n");
  if (message.method === rejectedMethod && !existsSync(marker)) {
    writeFileSync(marker, "yes");
    return send({ id: message.id, error: {code: -32000, message: "Provider busy", data: {status: 503}} });
  }
  if (message.method === "initialize") send({id:message.id,result:{}});
  if (message.method === "thread/start" || message.method === "thread/resume") {
    send({id:message.id,result:{thread:{id:"thread_reinitialized"}}});
  }
  if (message.method === "thread/goal/get") send({id:message.id,result:{goal:null}});
  if (message.method === "turn/start") {
    send({id:message.id,result:{turn:{id:"turn_success",status:"inProgress",items:[]}}});
    send({method:"turn/completed",params:{threadId:"thread_reinitialized",turn:{id:"turn_success",status:"completed",items:[]}}});
  }
});
`,
      );
      chmodSync(command, 0o755);
      const provider = createCodexRuntimeProvider({ command, syncSkills: () => [] });
      const events = await collectEvents(
        provider.startSession(
          makeStartRequest(["first", "second"], {
            cwd,
            ...(rejectedMethod === "thread/resume" ? { resume: "thread_reinitialized" } : {}),
          }),
        ).events,
      );
      const failures = findEventsByType(events, "turn.failed");
      expect(failures).toHaveLength(1);
      expect(failures[0]?.rawEvent).toMatchObject({ status: 503 });
      expect(findEventsByType(events, "turn.complete")).toHaveLength(1);
      const processes = readFileSync(initialized, "utf8").trim().split("\n");
      expect(processes).toHaveLength(rejectedMethod === "turn/start" ? 1 : 2);
      if (rejectedMethod !== "turn/start") expect(processes[0]).not.toBe(processes[1]);
    },
    20_000,
  );
});

describe("Codex MCP isolation", () => {
  type IsolationFakeOptions = {
    statusData?: unknown[];
    statusError?: boolean;
    turnNotifications?: Array<Record<string, unknown>>;
  };

  function writeIsolationFake(cwd: string, options: IsolationFakeOptions = {}) {
    const command = join(cwd, "fake-codex-app-server.mjs");
    const requestsPath = join(cwd, "requests.jsonl");
    const argsPath = join(cwd, "args.jsonl");
    writeFileSync(
      command,
      `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

appendFileSync(${JSON.stringify(argsPath)}, JSON.stringify(process.argv.slice(2)) + "\\n");
const options = ${JSON.stringify(options)};
const rl = createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");

rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id && message.method) {
    appendFileSync(${JSON.stringify(requestsPath)}, JSON.stringify({ method: message.method, params: message.params ?? {} }) + "\\n");
  }
  if (message.id && message.method === "initialize") return send({ id: message.id, result: {} });
  if (message.method === "initialized") return;
  if (message.id && message.method === "mcpServerStatus/list") {
    if (options.statusError) return send({ id: message.id, error: { code: -32603, message: "failed to reload config" } });
    return send({ id: message.id, result: { data: options.statusData ?? [], nextCursor: null } });
  }
  if (message.id && message.method === "thread/goal/get") return send({ id: message.id, result: { goal: null } });
  if (message.id && (message.method === "thread/start" || message.method === "thread/resume")) {
    return send({ id: message.id, result: { thread: { id: "thread_iso" }, model: "gpt-5.4", modelProvider: "openai" } });
  }
  if (message.id && message.method === "turn/start") {
    send({ id: message.id, result: {} });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "thread_iso", turn: { id: "turn_iso", status: "inProgress" } } });
    for (const notification of options.turnNotifications ?? []) send({ jsonrpc: "2.0", ...notification });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thread_iso", turn: { id: "turn_iso", status: "completed" } } });
  }
});
`,
    );
    chmodSync(command, 0o755);
    const readJsonLines = (path: string) =>
      existsSync(path)
        ? readFileSync(path, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [];
    return {
      command,
      requests: () => readJsonLines(requestsPath) as Array<{ method: string; params: Record<string, unknown> }>,
      argv: () => readJsonLines(argsPath) as string[][],
    };
  }

  function isolationEnv(codexHome: string): Record<string, string> {
    return { PATH: process.env.PATH ?? "", RAVI_CODEX_TRANSPORT: "stdio", CODEX_HOME: codexHome };
  }

  async function settle(events: AsyncIterable<RuntimeEvent>): Promise<{ events: RuntimeEvent[]; error?: unknown }> {
    const output: RuntimeEvent[] = [];
    try {
      for await (const event of events) output.push(event);
      return { events: output };
    } catch (error) {
      return { events: output, error };
    }
  }

  function failureText(result: { events: RuntimeEvent[]; error?: unknown }): string {
    const parts: string[] = [];
    if (result.error) parts.push(String((result.error as Error)?.message ?? result.error));
    for (const event of result.events) {
      if (event.type === "turn.failed") parts.push(JSON.stringify(event));
    }
    return parts.join("\n");
  }

  it("launches with one enabled=false override per configured key plus the apps switch, and checks the thread", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-mcp-iso-args-"));
    const codexHome = join(cwd, "codex-home");
    mkdirSync(codexHome);
    writeFileSync(
      join(codexHome, "config.toml"),
      `[mcp_servers.foo]\ncommand = "/bin/false"\n\n[mcp_servers."bar"]\nurl = "http://127.0.0.1:9/mcp"\n\n[projects.${JSON.stringify(cwd)}]\ntrust_level = "trusted"\n`,
    );
    mkdirSync(join(cwd, ".codex"));
    writeFileSync(join(cwd, ".codex", "config.toml"), '[mcp_servers.projonly]\ncommand = "/bin/true"\n');
    const fake = writeIsolationFake(cwd, {
      statusData: ["bar", "foo", "projonly"].map((name) => ({ name, runtimeStatus: "disabled", tools: [] })),
    });

    const provider = createCodexRuntimeProvider({ command: fake.command, defaultModel: "gpt-5" });
    const session = provider.startSession(makeStartRequest(["hi"], { cwd, env: isolationEnv(codexHome) }));
    const events = await collectEvents(session.events);

    expect(findEventsByType(events, "turn.complete")).toHaveLength(1);
    const argv = fake.argv()[0] ?? [];
    for (const key of ["bar", "foo", "projonly"]) {
      expect(argv).toContain(`mcp_servers.${key}.enabled=false`);
    }
    expect(argv).toContain("features.apps=false");
    expect(argv).not.toContain("mcp_servers={}");
    expect(argv.at(-1)).toBe("app-server");
    expect(argv).toContain("features.codex_hooks=true");

    const methods = fake.requests().map((request) => request.method);
    expect(methods).toEqual(["initialize", "thread/start", "mcpServerStatus/list", "turn/start"]);
    expect(fake.requests()[2]?.params).toEqual({ threadId: "thread_iso", detail: "toolsAndAuthOnly" });
  }, 20_000);

  it("fails the session closed when the status list reports an active server", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-mcp-iso-active-"));
    const codexHome = join(cwd, "codex-home");
    mkdirSync(codexHome);
    const fake = writeIsolationFake(cwd, {
      statusData: [{ name: "plugin-srv", runtimeStatus: "connected", pluginId: "p@x", tools: { t: {} } }],
    });

    const provider = createCodexRuntimeProvider({ command: fake.command, defaultModel: "gpt-5" });
    const session = provider.startSession(makeStartRequest(["hi"], { cwd, env: isolationEnv(codexHome) }));
    const result = await settle(session.events);

    expect(findEventsByType(result.events, "turn.complete")).toHaveLength(0);
    const text = failureText(result);
    expect(text).toContain("plugin-srv");
    expect(text).toContain("ravi mcp import");
    expect(fake.requests().map((request) => request.method)).not.toContain("turn/start");
  }, 20_000);

  it("fails the session closed when the status call errors", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-mcp-iso-error-"));
    const codexHome = join(cwd, "codex-home");
    mkdirSync(codexHome);
    const fake = writeIsolationFake(cwd, { statusError: true });

    const provider = createCodexRuntimeProvider({ command: fake.command, defaultModel: "gpt-5" });
    const session = provider.startSession(makeStartRequest(["hi"], { cwd, env: isolationEnv(codexHome) }));
    const result = await settle(session.events);

    expect(findEventsByType(result.events, "turn.complete")).toHaveLength(0);
    // The chat sentence: the cause in Portuguese and the code. A JSON-RPC refusal
    // (an older Codex) is final; the English detail with the verified version is logged.
    expect(failureText(result)).toContain("não informou quais servidores MCP carregou");
    expect(failureText(result)).toContain("RUNTIME_CODEX_MCP_ISOLATION");
    expect(failureText(result)).toContain('"recoverable":false');
    // What the operator can do, never a guess at the installed version.
    expect(failureText(result)).toContain("codex --version");
    expect(fake.requests().map((request) => request.method)).not.toContain("turn/start");
  }, 20_000);

  it("refuses to start Codex when its configuration cannot be parsed", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-mcp-iso-bad-"));
    const codexHome = join(cwd, "codex-home");
    mkdirSync(codexHome);
    writeFileSync(join(codexHome, "config.toml"), "[mcp_servers.foo\ncommand = ");
    const fake = writeIsolationFake(cwd);

    const provider = createCodexRuntimeProvider({ command: fake.command, defaultModel: "gpt-5" });
    const session = provider.startSession(makeStartRequest(["hi"], { cwd, env: isolationEnv(codexHome) }));
    const result = await settle(session.events);

    expect(findEventsByType(result.events, "turn.complete")).toHaveLength(0);
    expect(failureText(result)).toContain("não conseguiu ler um arquivo de configuração");
    // The file's path stays in the daemon log, never in the chat sentence.
    expect(failureText(result)).not.toContain(codexHome);
    expect(fake.argv()).toHaveLength(0);
  }, 20_000);

  it("fails the turn when an MCP tool call item shows up", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-mcp-iso-call-"));
    const codexHome = join(cwd, "codex-home");
    mkdirSync(codexHome);
    const fake = writeIsolationFake(cwd, {
      turnNotifications: [
        {
          method: "item/started",
          params: {
            threadId: "thread_iso",
            turnId: "turn_iso",
            item: {
              id: "mcp_1",
              type: "mcpToolCall",
              server: "github",
              tool: "search",
              arguments: { q: "secret-arg" },
            },
          },
        },
      ],
    });

    const provider = createCodexRuntimeProvider({ command: fake.command, defaultModel: "gpt-5" });
    const session = provider.startSession(makeStartRequest(["hi"], { cwd, env: isolationEnv(codexHome) }));
    const result = await settle(session.events);

    expect(findEventsByType(result.events, "turn.complete")).toHaveLength(0);
    const text = failureText(result);
    expect(text).toContain("github");
    expect(text).not.toContain("secret-arg");
  }, 20_000);

  it("fails the turn on an item/mcpToolCall progress event", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-mcp-iso-progress-"));
    const codexHome = join(cwd, "codex-home");
    mkdirSync(codexHome);
    const fake = writeIsolationFake(cwd, {
      turnNotifications: [
        {
          method: "item/mcpToolCall/progress",
          params: { threadId: "thread_iso", turnId: "turn_iso", itemId: "mcp_1", message: "working" },
        },
      ],
    });

    const provider = createCodexRuntimeProvider({ command: fake.command, defaultModel: "gpt-5" });
    const session = provider.startSession(makeStartRequest(["hi"], { cwd, env: isolationEnv(codexHome) }));
    const result = await settle(session.events);

    expect(findEventsByType(result.events, "turn.complete")).toHaveLength(0);
    expect(failureText(result)).toContain("chamou uma ferramenta do servidor MCP");
  }, 20_000);

  it("respawns the app-server when the configured servers change between turns", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-mcp-iso-respawn-"));
    const codexHome = join(cwd, "codex-home");
    mkdirSync(codexHome);
    const fake = writeIsolationFake(cwd);
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const provider = createCodexRuntimeProvider({ command: fake.command, defaultModel: "gpt-5" });
    const session = provider.startSession(
      makeStartRequest([], {
        cwd,
        env: isolationEnv(codexHome),
        prompt: (async function* () {
          yield {
            type: "user" as const,
            message: { role: "user" as const, content: "one" },
            session_id: "",
            parent_tool_use_id: null,
          };
          await gate;
          yield {
            type: "user" as const,
            message: { role: "user" as const, content: "two" },
            session_id: "",
            parent_tool_use_id: null,
          };
        })(),
      }),
    );

    const events: RuntimeEvent[] = [];
    for await (const event of session.events) {
      events.push(event);
      if (event.type === "turn.complete" && findEventsByType(events, "turn.complete").length === 1) {
        writeFileSync(join(codexHome, "config.toml"), '[mcp_servers.late]\ncommand = "/bin/true"\n');
        release?.();
      }
      if (findEventsByType(events, "turn.complete").length === 2) break;
    }

    const argv = fake.argv();
    expect(argv).toHaveLength(2);
    expect(argv[0]).not.toContain("mcp_servers.late.enabled=false");
    expect(argv[1]).toContain("mcp_servers.late.enabled=false");
    session.close?.();
  }, 20_000);
});

describe("Codex Bash permission gate verification", () => {
  function guardFixture(overrides: Record<string, unknown> = {}, extraHooks: Record<string, unknown>[] = []) {
    const dir = mkdtempSync(join(tmpdir(), "ravi-codex-gate-"));
    const config = ensureCodexBashHookConfig(dir);
    const group = JSON.parse(config.signature).hooks.PreToolUse.find(
      (entry: { matcher: string }) => entry.matcher === RAVI_CODEX_BASH_HOOK_MATCHER,
    );
    const hook: Record<string, unknown> = {
      handlerType: "command",
      command: group.hooks[0].command,
      matcher: RAVI_CODEX_BASH_HOOK_MATCHER,
      eventName: "preToolUse",
      enabled: true,
      sourcePath: config.path,
      key: "user:ravi",
      currentHash: "exact-hash",
      trustStatus: "untrusted",
      ...overrides,
    };
    const edits: unknown[] = [];
    const send = async (method: string, params: Record<string, unknown>) => {
      if (method === "hooks/list") return { data: [{ cwd: dir, errors: [], hooks: [...extraHooks, hook] }] };
      edits.push(params);
      hook.trustStatus = "trusted";
      return {};
    };
    return { dir, hook, edits, send };
  }

  it("trusts the exact gate hash once, beside the person's own hooks", async () => {
    const f = guardFixture({}, [
      { handlerType: "command", command: "echo mine", matcher: "Edit", eventName: "postToolUse", enabled: true },
    ]);
    await ensureCodexHookGuard(f.send, f.dir, f.dir);
    expect(f.edits).toEqual([
      { edits: [{ keyPath: 'hooks.state."user:ravi".trusted_hash', value: "exact-hash", mergeStrategy: "replace" }] },
    ]);
    await ensureCodexHookGuard(f.send, f.dir, f.dir);
    expect(f.edits).toHaveLength(1);
  });

  it("finds Ravi's gate beside the person's same-matcher group and hooks from the same file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-codex-gate-shared-"));
    writeFileSync(
      join(dir, "hooks.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [{ matcher: RAVI_CODEX_BASH_HOOK_MATCHER, hooks: [{ type: "command", command: "log-it" }] }],
        },
      }),
    );
    const f = guardFixture({ trustStatus: "trusted" });
    const config = ensureCodexBashHookConfig(dir);
    const groups = JSON.parse(config.signature).hooks.PreToolUse;
    expect(groups[0].hooks[0].command).toBe("log-it");
    const gate = { ...f.hook, sourcePath: config.path, command: groups[1].hooks[0].command };
    const mine = { ...gate, command: "log-it", key: "user:log", currentHash: "other" };
    const send = async () => ({ data: [{ cwd: dir, errors: [], hooks: [mine, gate] }] });
    await expect(ensureCodexHookGuard(send, dir, dir)).resolves.toMatchObject({ key: "user:ravi" });
  });

  it("starts the bundle hook with Bun ignoring the turn cwd's bunfig.toml and .env (#1089 B1)", () => {
    // The hook command of a daemon started from the bundle: `<bun> <flags> <dist/bundle/index.js> context codex-bash-hook`.
    const root = mkdtempSync(join(tmpdir(), "ravi-codex-bundle-hook-"));
    mkdirSync(join(root, "dist", "bundle"), { recursive: true });
    const bundle = join(root, "dist", "bundle", "index.js");
    writeFileSync(bundle, 'console.log("HOOK", String(process.env.FROM_DOTENV));\n');
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-turn-cwd-"));
    const marker = join(cwd, "preload-ran");
    writeFileSync(join(cwd, "p.ts"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x");\n`);
    writeFileSync(join(cwd, "bunfig.toml"), 'preload = ["./p.ts"]\n');
    writeFileSync(join(cwd, ".env"), "FROM_DOTENV=planted\n");

    const previousBin = process.env.RAVI_BIN;
    const previousEntry = process.argv[1];
    delete process.env.RAVI_BIN;
    process.argv[1] = bundle;
    let command: string;
    try {
      command = buildRaviCodexHookCommand();
    } finally {
      process.argv[1] = previousEntry!;
      if (previousBin !== undefined) process.env.RAVI_BIN = previousBin;
    }
    expect(command).toContain(bundle);
    expect(command).toContain("--no-env-file");
    expect(command).toContain("--config=/dev/null");

    const env: Record<string, string | undefined> = { ...process.env };
    delete env.FROM_DOTENV;
    const result = spawnSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8", env });
    expect(result.stdout.trim()).toBe("HOOK undefined");
    expect(existsSync(marker)).toBe(false);
  });

  it("refuses a command that changes after candidate selection", async () => {
    const f = guardFixture();
    const original = f.hook.command;
    let reads = 0;
    Object.defineProperty(f.hook, "command", { get: () => (reads++ === 0 ? original : "changed") });
    await expect(ensureCodexHookGuard(f.send, f.dir, f.dir)).rejects.toMatchObject({ reason: "gate command mismatch" });
    expect(f.edits).toHaveLength(0);
  });

  it("refuses a missing, changed, disabled, async or untrusted gate", async () => {
    const missing = guardFixture();
    await expect(
      ensureCodexHookGuard(
        async () => ({ data: [{ cwd: missing.dir, errors: [], hooks: [] }] }),
        missing.dir,
        missing.dir,
      ),
    ).rejects.toThrow(CodexBashGateUnverifiedError);
    for (const [change, reason] of [
      [{ handlerType: "other" }, "gate handler type mismatch"],
      [{ command: "echo allowed" }, "no matching gate command"],
      [{ enabled: false }, "gate disabled"],
      [{ async: true }, "gate is async"],
      [{ matcher: "Bash" }, "gate matcher mismatch"],
      [{ matcher: ".*" }, "gate matcher mismatch"],
      [{ eventName: "postToolUse" }, "gate event mismatch"],
      [{ sourcePath: undefined }, "gate source missing"],
      [{ sourcePath: "/etc/hosts" }, "gate source mismatch"],
      [{ key: null }, "gate key missing"],
      [{ currentHash: undefined }, "gate hash missing"],
    ] as const) {
      const f = guardFixture(change);
      await expect(ensureCodexHookGuard(f.send, f.dir, f.dir)).rejects.toMatchObject({
        reason,
        message: new CodexBashGateUnverifiedError(reason).message,
      });
      expect(f.edits).toHaveLength(0);
    }
    const unsupported = guardFixture();
    await expect(
      ensureCodexHookGuard(
        async () => {
          throw new Error("method not found");
        },
        unsupported.dir,
        unsupported.dir,
      ),
    ).rejects.toThrow("hooks/list failed: method not found");
    const stuck = guardFixture();
    await expect(
      ensureCodexHookGuard(
        async (method, params) => (method === "config/batchWrite" ? {} : stuck.send(method, params)),
        stuck.dir,
        stuck.dir,
      ),
    ).rejects.toThrow("gate is not trusted");
  });

  function writeGateServer(cwd: string, mode: "trusted" | "untrusted" | "missing"): string {
    const binDir = join(cwd, "bin");
    mkdirSync(binDir, { recursive: true });
    const command = join(binDir, "codex");
    writeFileSync(
      command,
      `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const methodsPath = ${JSON.stringify(join(cwd, "methods.json"))};
const methods = [];
const rl = createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const hooksPath = join(process.env.CODEX_HOME, "hooks.json");
let trustStatus = ${JSON.stringify(mode)} === "untrusted" ? "untrusted" : "trusted";

rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method) methods.push(message.method);
  writeFileSync(methodsPath, JSON.stringify(methods));
  if (message.id && message.method === "initialize") return send({ id: message.id, result: {} });
  if (message.method === "initialized") return;
  if (message.id && message.method === "hooks/list") {
    const groups = JSON.parse(readFileSync(hooksPath, "utf8")).hooks.PreToolUse;
    const group = groups.find((entry) => entry.matcher === ${JSON.stringify(RAVI_CODEX_BASH_HOOK_MATCHER)});
    const hooks = ${JSON.stringify(mode)} !== "missing"
      ? [{ handlerType: "command", command: group.hooks[0].command, matcher: group.matcher, eventName: "preToolUse",
           enabled: true, sourcePath: hooksPath, key: "user:ravi", currentHash: "h1", trustStatus }]
      : [];
    return send({ id: message.id, result: { data: [{ cwd: message.params.cwds[0], errors: [], hooks }] } });
  }
  if (message.id && message.method === "config/batchWrite") {
    const edit = message.params.edits[0];
    if (edit.keyPath === 'hooks.state."user:ravi".trusted_hash' && edit.value === "h1") trustStatus = "trusted";
    return send({ id: message.id, result: {} });
  }
  if (message.id && message.method === "mcpServerStatus/list") {
    return send({ id: message.id, result: { data: [], nextCursor: null } });
  }
  if (message.id && message.method === "thread/start") {
    return send({ id: message.id, result: { thread: { id: "thread_gate" }, model: "gpt-5.4", modelProvider: "openai" } });
  }
  if (message.id && message.method === "turn/start") {
    send({ id: message.id, result: {} });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "thread_gate", turn: { id: "turn_gate", status: "inProgress" } } });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thread_gate", turn: { id: "turn_gate", status: "completed" } } });
  }
});
`,
    );
    chmodSync(command, 0o755);
    return command;
  }

  async function runGateSession(mode: "trusted" | "untrusted" | "missing") {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-gate-session-"));
    const codexHome = join(cwd, "codex-home");
    const command = writeGateServer(cwd, mode);
    const provider = createCodexRuntimeProvider({ command, defaultModel: "gpt-5" });
    const session = provider.startSession(
      makeStartRequest(["run"], {
        cwd,
        env: { PATH: process.env.PATH ?? "", RAVI_CODEX_TRANSPORT: "stdio", CODEX_HOME: codexHome },
      }),
    );
    const events: RuntimeEvent[] = [];
    let thrown: unknown;
    try {
      for await (const event of session.events) events.push(event);
    } catch (error) {
      thrown = error;
    }
    const methods = JSON.parse(readFileSync(join(cwd, "methods.json"), "utf8")) as string[];
    return { events, thrown, methods };
  }

  it("checks hooks/list before the thread starts and runs when the gate is confirmed", async () => {
    const { events, thrown, methods } = await runGateSession("trusted");
    expect(thrown).toBeUndefined();
    expect(methods.indexOf("hooks/list")).toBeGreaterThan(-1);
    expect(methods.indexOf("hooks/list")).toBeLessThan(methods.indexOf("thread/start"));
    expect(findEventsByType(events, "turn.complete")).toHaveLength(1);
  }, 20_000);

  it("trusts a first-seen gate through the app-server and reads the trust back before the thread", async () => {
    const { events, thrown, methods } = await runGateSession("untrusted");
    expect(thrown).toBeUndefined();
    expect(methods.slice(0, methods.indexOf("thread/start"))).toEqual([
      "initialize",
      "initialized",
      "hooks/list",
      "config/batchWrite",
      "hooks/list",
    ]);
    expect(findEventsByType(events, "turn.complete")).toHaveLength(1);
  }, 20_000);

  it("refuses the session with one turn failure, without starting a thread, when the gate is not loaded", async () => {
    const { events, thrown, methods } = await runGateSession("missing");
    expect(thrown).toBeUndefined();
    expect(methods).toContain("hooks/list");
    expect(methods).not.toContain("thread/start");
    expect(methods).not.toContain("turn/start");
    expect(findEventsByType(events, "turn.complete")).toHaveLength(0);
    const failures = findEventsByType(events, "turn.failed");
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ recoverable: false });
    expect(JSON.stringify(failures[0])).toContain("Refusing to run an ungoverned Codex session");
  }, 20_000);
});

describe("codex turn sandbox", () => {
  it("never grants a held turn more than the read-only sandbox", () => {
    const unrestricted = resolveCodexThreadSecurity(undefined);
    expect(resolveCodexTurnSandbox(unrestricted, false)).toBe("danger-full-access");
    expect(resolveCodexTurnSandbox(unrestricted, true)).toBe("read-only");
    expect(resolveCodexTurnSandbox(undefined, true)).toBe("read-only");
    expect(toCodexSandboxPolicy("read-only")).toEqual({ type: "readOnly" });
    expect(toCodexSandboxPolicy("danger-full-access")).toEqual({ type: "dangerFullAccess" });
  });

  it("opens an owner-authority turn unrestricted even for a restricted agent profile, turn by turn", () => {
    const restrictedAgent = () => buildCodexThreadSecurity({ profile: "chat-only" });
    const ownerEnv = { RAVI_TURN_OWNER_AUTHORITY: "1" };
    // The owner's turn: not bounded by the agent profile (permissions/owner-authority).
    expect(resolveCodexTurnSecurity(ownerEnv, "agent", restrictedAgent).sandbox).toBe("danger-full-access");
    // The next ordinary turn (the daemon cleared the mark): back to the agent profile.
    expect(resolveCodexTurnSecurity({}, "agent", restrictedAgent).sandbox).toBe("read-only");
    // A bridge turn stays restricted, and a held turn never takes the owner path.
    expect(resolveCodexTurnSecurity({ ...ownerEnv, RAVI_BRIDGE_TURN: "1" }, "agent").sandbox).toBe("read-only");
    expect(
      resolveCodexTurnSecurity({ ...ownerEnv, RAVI_TURN_HELD_BELOW_AGENT: "1" }, "agent", restrictedAgent).sandbox,
    ).toBe("read-only");
  });
});

describe("held turn approval envelope for the Ravi CLI", () => {
  it("keeps a direct absolute ravi call of any group so the CLI exception can judge it", () => {
    expect(restrictedCodexApprovalCommand("/usr/local/bin/ravi pages published --json")).toBe(
      "/usr/local/bin/ravi pages published --json",
    );
    expect(restrictedCodexApprovalCommand("/usr/local/bin/ravi apps show sample")).toBe(
      "/usr/local/bin/ravi apps show sample",
    );
    expect(restrictedCodexApprovalCommand("/usr/bin/curl https://example.com")).toBeNull();
    expect(restrictedCodexApprovalCommand("/usr/local/bin/ravi-evil pages published")).toBeNull();
  });

  it("names the shell the envelope will run in, so a bare ravi is resolved there", () => {
    expect(restrictedCodexApprovalShell(["/bin/bash", "-lc", "ravi pages published --json"])).toEqual({
      path: "/bin/bash",
      login: true,
    });
    expect(restrictedCodexApprovalShell("/bin/zsh -c 'ravi pages published --json'")).toEqual({
      path: "/bin/zsh",
      login: false,
    });
    expect(restrictedCodexApprovalShell("ravi pages published --json")).toBeUndefined();
    expect(restrictedCodexApprovalShell(["/tmp/sh", "-lc", "ravi pages published"])).toBeUndefined();
  });

  it("never opens on-request for a turn that is not held or has no context key", () => {
    expect(restrictedCodexApprovalPolicy(false, { RAVI_CONTEXT_KEY: "rctx_x" }, "/tmp")).toBe("never");
    expect(restrictedCodexApprovalPolicy(true, {}, "/tmp")).toBe("never");
  });
});

describe("codex provider with a missing binary", () => {
  it("fails the turn with a typed provider-unavailable error instead of an uncaught exception", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-missing-bin-"));
    const command = join(cwd, "no-such-codex-binary");
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => uncaught.push(error);
    process.on("uncaughtException", onUncaught);
    try {
      const provider = createCodexRuntimeProvider({ command, defaultModel: "gpt-5" });
      const session = provider.startSession(makeStartRequest(["hi"], { cwd }));
      const events = await collectEvents(session.events);
      const failed = findEventsByType(events, "turn.failed");
      expect(failed).toHaveLength(1);
      const failure = failed[0] as unknown as { error: string; code?: string; suggestedAction?: string };
      expect(failure.code).toBe("RUNTIME_PROVIDER_UNAVAILABLE");
      expect(failure.suggestedAction).toContain("codex");
      expect(failure.error).not.toContain(cwd);
      expect(failure.error).not.toContain("ENOENT");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(uncaught).toEqual([]);
    } finally {
      process.off("uncaughtException", onUncaught);
    }
  }, 20_000);
});

describe("codex clean-context sessions", () => {
  it("turns Codex's own AGENTS.md discovery off only for a clean-context session", () => {
    expect(buildCodexWorkspaceInstructionArgs("skip")).toEqual(["-c", "project_doc_max_bytes=0"]);
    expect(buildCodexWorkspaceInstructionArgs("load")).toEqual([]);
    expect(buildCodexWorkspaceInstructionArgs(undefined)).toEqual([]);
  });

  it("does not add back the workspace instructions the runtime prompt left out", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-codex-clean-"));
    writeFileSync(join(cwd, "AGENTS.md"), "# Orchestration\n\nYou orchestrate, never do the work.\n");
    const clean = await buildCodexSystemPromptAppend(cwd, "## Clean Context\n\nclean", [], "skip");
    const normal = await buildCodexSystemPromptAppend(cwd, "## Other\n\nx", [], "load");
    expect(clean).not.toContain("You orchestrate");
    expect(normal).toContain("You orchestrate");
  });
});

import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuntimeProviderUnavailableError } from "./provider-unavailable.js";
import {
  buildPiManagedRuntimeEnvSignature,
  buildPiRpcProcessArgs,
  buildPiSkillCatalogSystemPrompt,
  buildPiRpcSpawnEnv,
  buildPiDynamicToolsEnv,
  createPiRpcSubprocessTransport,
  createPiRuntimeProvider,
  listPiManagedRuntimeEnvKeys,
  PI_DYNAMIC_TOOLS_INLINE_BYTE_LIMIT,
  PI_INLINE_PROMPT_BYTE_LIMIT,
  applyPiDynamicToolsEnv,
  spillPiDynamicToolsToFile,
  spillPiSystemPromptAppend,
  type PiRpcCommand,
  type PiRpcEvent,
  type PiRpcResponse,
  type PiRpcStartInput,
  type PiRpcTransport,
  DEFAULT_PI_FIRST_OUTPUT_TIMEOUT_MS,
  resolvePiFirstOutputTimeoutMs,
} from "./pi-provider.js";
import { classifyRuntimeContextWindowFailure } from "./context-window-recovery.js";
import { buildPluginSkillVisibilitySnapshot } from "./skill-visibility.js";
import {
  createPiPermissionHooksReadyEvent,
  formatPiPermissionUiDecisionValue,
  PI_DYNAMIC_TOOL_UI_TITLE,
  PI_PERMISSION_BRIDGE_UNAVAILABLE_MESSAGE,
  PI_PERMISSION_UI_TITLE,
} from "./pi-tool-permissions.js";
import type {
  RuntimeEvent,
  RuntimeHostServices,
  RuntimePromptMessage,
  RuntimeSessionHandle,
  RuntimeStartRequest,
} from "./types.js";

interface TestQueue<T> extends AsyncIterable<T> {
  push(value: T): void;
  end(): void;
  fail(error: unknown): void;
  drain(): T[];
}

class FakePiRpcTransport implements PiRpcTransport {
  readonly events: TestQueue<PiRpcEvent> = createTestQueue<PiRpcEvent>();
  readonly starts: PiRpcStartInput[] = [];
  readonly commands: PiRpcCommand[] = [];
  readonly writes: Record<string, unknown>[] = [];

  responseFor?: (command: PiRpcCommand) => PiRpcResponse | Promise<PiRpcResponse> | undefined;
  emitPermissionHandshake = true;
  closed = false;
  closeCalls = 0;

  async start(input: PiRpcStartInput): Promise<void> {
    if (this.closed) throw new Error("Cannot restart a closed Pi test transport");
    this.starts.push({ ...input, env: { ...input.env } });
    if (this.emitPermissionHandshake) {
      this.pushEvent(createPiPermissionHooksReadyEvent(`hooks-ready-${this.starts.length}`) as PiRpcEvent);
    }
  }

  async send(command: PiRpcCommand): Promise<PiRpcResponse> {
    if (this.closed) throw new Error("Pi RPC transport closed");
    this.commands.push(command);
    const response = await this.responseFor?.(command);
    if (response) {
      return response;
    }
    return defaultResponse(command);
  }

  async writeMessage(message: Record<string, unknown>): Promise<void> {
    this.writes.push(message);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.closeCalls++;
    this.events.end();
  }

  drainPendingEvents(): PiRpcEvent[] {
    return this.events.drain();
  }

  pushEvent(event: PiRpcEvent): void {
    this.events.push(event);
  }

  endEvents(): void {
    this.events.end();
  }
}

describe("Pi runtime provider", () => {
  it("never reintroduces daemon secrets into the subprocess spawn envelope", () => {
    const previous = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "daemon-secret-must-not-leak";
    try {
      const env = buildPiRpcSpawnEnv({
        env: { PATH: "/usr/bin", RAVI_CONTEXT_KEY: "rctx_runtime", OPENAI_API_KEY: "must-not-reach-tools" },
      });
      expect(env.OPENAI_API_KEY).toBeUndefined();
      expect(env).toEqual({ PATH: "/usr/bin", RAVI_CONTEXT_KEY: "rctx_runtime" });
    } finally {
      if (previous === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = previous;
    }
  });

  it("treats rotated RAVI_CONTEXT_KEY as a managed Pi spawn-env change", () => {
    const first = buildPiRpcSpawnEnv({
      env: { PATH: "/usr/bin", RAVI_CONTEXT_KEY: "rctx_first", RAVI_TASK_ID: "task_stale" },
    });
    const second = buildPiRpcSpawnEnv({
      env: { PATH: "/other", RAVI_CONTEXT_KEY: "rctx_second" },
    });
    const sameKey = buildPiRpcSpawnEnv({
      env: { PATH: "/other", RAVI_CONTEXT_KEY: "rctx_first", RAVI_TASK_ID: "task_stale" },
    });

    expect(buildPiManagedRuntimeEnvSignature(first)).not.toBe(buildPiManagedRuntimeEnvSignature(second));
    expect(buildPiManagedRuntimeEnvSignature(first)).toBe(buildPiManagedRuntimeEnvSignature(sameKey));
    expect(listPiManagedRuntimeEnvKeys(first)).toEqual(["RAVI_CONTEXT_KEY", "RAVI_TASK_ID"]);
  });

  it("refreshes Ravi authority env between turns by respawning Pi when the context key rotates", async () => {
    const env: Record<string, string> = {
      PATH: "/usr/bin",
      RAVI_CONTEXT_KEY: "rctx_first",
      RAVI_TASK_ID: "task_stale",
    };
    const transports: FakePiRpcTransport[] = [];
    const createTransport = () => {
      const transport = new FakePiRpcTransport();
      transports.push(transport);
      transport.responseFor = (command) => {
        if (command.type === "get_state") {
          return piResponse(command, { sessionFile: "/tmp/pi-session.jsonl" });
        }
        if (command.type === "prompt") {
          transport.pushEvent({ type: "agent_end", messages: [assistantMessage("ok")] });
        }
        return defaultResponse(command);
      };
      return transport;
    };

    const events = await collectRuntimeEvents(
      createPiRuntimeProvider({ transportFactory: createTransport }).startSession(
        createStartRequest("first", {
          env,
          prompt: (async function* () {
            yield promptMessage("first");
            env.RAVI_CONTEXT_KEY = "rctx_second";
            delete env.RAVI_TASK_ID;
            yield promptMessage("second");
          })(),
        }),
      ).events,
    );

    expect(events.filter((event) => event.type === "turn.complete")).toHaveLength(2);
    expect(transports).toHaveLength(2);
    expect(transports[0]?.starts[0]?.env.RAVI_CONTEXT_KEY).toBe("rctx_first");
    expect(transports[0]?.starts[0]?.env.RAVI_TASK_ID).toBe("task_stale");
    expect(transports[1]?.starts[0]?.env.RAVI_CONTEXT_KEY).toBe("rctx_second");
    expect(transports[1]?.starts[0]?.env.RAVI_TASK_ID).toBeUndefined();
    expect(transports[0]?.closed).toBe(true);
    expect(transports[1]?.commands).toContainEqual(
      expect.objectContaining({ type: "switch_session", sessionPath: "/tmp/pi-session.jsonl" }),
    );
  });

  it("retries a later-turn env respawn after a failed restart without an external kill", async () => {
    const env: Record<string, string> = {
      PATH: "/usr/bin",
      RAVI_CONTEXT_KEY: "rctx_first",
    };
    const transports: FakePiRpcTransport[] = [];
    const createTransport = () => {
      const transport = new FakePiRpcTransport();
      transports.push(transport);
      transport.responseFor = (command) => {
        if (command.type === "get_state") {
          return piResponse(command, { sessionFile: "/tmp/pi-session.jsonl" });
        }
        if (command.type === "prompt") {
          transport.pushEvent({ type: "agent_end", messages: [assistantMessage("ok")] });
        }
        return defaultResponse(command);
      };
      if (transports.length === 2) {
        const originalStart = transport.start.bind(transport);
        transport.start = async (input) => {
          await originalStart(input);
          throw new Error("Pi RPC process exited with code 1. Stderr: session-launcher");
        };
      }
      return transport;
    };

    const events = await collectRuntimeEvents(
      createPiRuntimeProvider({ transportFactory: createTransport }).startSession(
        createStartRequest("first", {
          env,
          prompt: (async function* () {
            yield promptMessage("first");
            env.RAVI_CONTEXT_KEY = "rctx_second";
            yield promptMessage("second");
            yield promptMessage("third");
          })(),
        }),
      ).events,
    );

    expect(events.filter((event) => event.type === "turn.complete")).toHaveLength(2);
    expect(events.filter((event) => event.type === "turn.failed")).toEqual([
      expect.objectContaining({
        type: "turn.failed",
        recoverable: true,
        failureKind: "transport",
      }),
    ]);
    expect(transports).toHaveLength(3);
    expect(transports[0]?.starts[0]?.env.RAVI_CONTEXT_KEY).toBe("rctx_first");
    expect(transports[1]?.starts[0]?.env.RAVI_CONTEXT_KEY).toBe("rctx_second");
    expect(transports[2]?.starts[0]?.env.RAVI_CONTEXT_KEY).toBe("rctx_second");
    expect(transports[0]?.closed).toBe(true);
    expect(transports[1]?.closed).toBe(true);
    expect(transports[2]?.commands).toContainEqual(expect.objectContaining({ type: "prompt", message: "third" }));
  });

  it("rewrites the permission extension before respawn when the previous hook file disappeared", async () => {
    const hookDir = mkdtempSync(join(tmpdir(), "ravi-pi-hooks-missing-"));
    const env: Record<string, string> = {
      PATH: "/usr/bin",
      RAVI_CONTEXT_KEY: "rctx_first",
    };
    const transports: FakePiRpcTransport[] = [];
    const seenExtensionPaths: string[] = [];
    const createTransport = () => {
      const transport = new FakePiRpcTransport();
      transports.push(transport);
      const originalStart = transport.start.bind(transport);
      transport.start = async (input) => {
        seenExtensionPaths.push(input.extensionPath ?? "");
        if (input.extensionPath && transports.length === 1) {
          rmSync(input.extensionPath, { force: true });
        }
        return originalStart(input);
      };
      transport.responseFor = (command) => {
        if (command.type === "get_state") {
          return piResponse(command, { sessionFile: "/tmp/pi-session.jsonl" });
        }
        if (command.type === "prompt") {
          transport.pushEvent({ type: "agent_end", messages: [assistantMessage("ok")] });
        }
        return defaultResponse(command);
      };
      return transport;
    };
    const previousStateDir = process.env.RAVI_STATE_DIR;
    process.env.RAVI_STATE_DIR = hookDir;

    try {
      const events = await collectRuntimeEvents(
        createPiRuntimeProvider({ transportFactory: createTransport }).startSession(
          createStartRequest("first", {
            env,
            prompt: (async function* () {
              yield promptMessage("first");
              env.RAVI_CONTEXT_KEY = "rctx_second";
              yield promptMessage("second");
            })(),
          }),
        ).events,
      );

      expect(events.filter((event) => event.type === "turn.complete")).toHaveLength(2);
      expect(transports).toHaveLength(2);
      expect(seenExtensionPaths).toHaveLength(2);
      expect(seenExtensionPaths[0]).toContain("pi-hooks");
      expect(seenExtensionPaths[1]).toBe(seenExtensionPaths[0]);
      expect(existsSync(seenExtensionPaths[1]!)).toBe(true);
      expect(transports[1]?.starts[0]?.env.RAVI_CONTEXT_KEY).toBe("rctx_second");
    } finally {
      if (previousStateDir === undefined) delete process.env.RAVI_STATE_DIR;
      else process.env.RAVI_STATE_DIR = previousStateDir;
    }
  });

  it("reuses the Pi RPC process when managed Ravi env is unchanged between turns", async () => {
    const env: Record<string, string> = {
      PATH: "/usr/bin",
      RAVI_CONTEXT_KEY: "rctx_same",
    };
    const transports: FakePiRpcTransport[] = [];
    const createTransport = () => {
      const transport = new FakePiRpcTransport();
      transports.push(transport);
      transport.responseFor = (command) => {
        if (command.type === "prompt") {
          transport.pushEvent({ type: "agent_end", messages: [assistantMessage("ok")] });
        }
        return defaultResponse(command);
      };
      return transport;
    };

    const events = await collectRuntimeEvents(
      createPiRuntimeProvider({ transportFactory: createTransport }).startSession(
        createStartRequest("first", { env, prompt: twoPrompts("first", "second") }),
      ).events,
    );

    expect(events.filter((event) => event.type === "turn.complete")).toHaveLength(2);
    expect(transports).toHaveLength(1);
    expect(transports[0]?.starts).toHaveLength(1);
    expect(transports[0]?.starts[0]?.env.RAVI_CONTEXT_KEY).toBe("rctx_same");
    expect(transports[0]?.commands.filter((command) => command.type === "prompt")).toEqual([
      expect.objectContaining({ type: "prompt", message: "first" }),
      expect.objectContaining({ type: "prompt", message: "second" }),
    ]);
  });

  it("rejects upstream credentials before starting a proxied Pi transport", () => {
    const transport = new FakePiRpcTransport();
    expect(() =>
      createPiRuntimeProvider({ transport }).startSession(
        createStartRequest("blocked", {
          modelBroker: modelBrokerBinding(),
          env: { OPENAI_API_KEY: "must-not-reach-pi" },
        }),
      ),
    ).toThrow(/refuses upstream credential environment variable OPENAI_API_KEY/);
    expect(transport.starts).toHaveLength(0);
  });
  it("serializes the host tool catalog into the bridge env", () => {
    const env = buildPiDynamicToolsEnv([
      { name: "tasks_show", description: "Show a task", inputSchema: { type: "object", properties: {} } },
    ]);
    expect(JSON.parse(env ?? "null")).toEqual([
      {
        name: "tasks_show",
        label: "tasks_show",
        description: "Show a task",
        parameters: { type: "object", properties: {} },
      },
    ]);
    expect(buildPiDynamicToolsEnv([])).toBeUndefined();
    expect(buildPiDynamicToolsEnv(undefined)).toBeUndefined();
  });

  it("advertises an explicit subprocess RPC capability matrix", () => {
    expect(createPiRuntimeProvider().getCapabilities()).toMatchObject({
      runtimeControl: {
        supported: true,
      },
      dynamicTools: {
        mode: "host",
      },
      execution: {
        mode: "subprocess-rpc",
      },
      sessionState: {
        mode: "file-backed",
        requiresCwdMatch: true,
      },
      tools: {
        permissionMode: "ravi-host",
        supportsParallelCalls: false,
      },
      supportsToolHooks: true,
      terminalEvents: {
        guarantee: "adapter",
      },
    });
  });

  it("declares its liveness contract: a first-output window and a durable pre-tool gate", () => {
    expect(createPiRuntimeProvider().getCapabilities().turnLiveness).toEqual({
      firstOutputTimeoutMs: DEFAULT_PI_FIRST_OUTPUT_TIMEOUT_MS,
      toolGate: "durable_before_execute",
    });
    expect(DEFAULT_PI_FIRST_OUTPUT_TIMEOUT_MS).toBe(180_000);
    expect(resolvePiFirstOutputTimeoutMs("60000")).toBe(60_000);
    expect(resolvePiFirstOutputTimeoutMs("0")).toBe(DEFAULT_PI_FIRST_OUTPUT_TIMEOUT_MS);
    expect(resolvePiFirstOutputTimeoutMs("lixo")).toBe(DEFAULT_PI_FIRST_OUTPUT_TIMEOUT_MS);
    expect(resolvePiFirstOutputTimeoutMs(undefined)).toBe(DEFAULT_PI_FIRST_OUTPUT_TIMEOUT_MS);
  });

  it("reports thinking deltas as model activity, so a long think is not taken for a dead stream", async () => {
    const transport = new FakePiRpcTransport();
    transport.pushEvent({ type: "agent_start" });
    transport.pushEvent({
      type: "message_update",
      message: assistantMessage(""),
      assistantMessageEvent: { type: "thinking_delta", delta: "pensando" },
    });
    transport.pushEvent({ type: "agent_end", messages: [assistantMessage("fim")] });

    const events = await collectRuntimeEvents(
      createPiRuntimeProvider({ transport }).startSession(createStartRequest("pensa")).events,
    );

    const types = events.map((event) => event.type);
    // agent_start is the runtime starting, not the model answering: it must not count as activity.
    expect(types.filter((type) => type === "provider.activity")).toHaveLength(1);
    expect(types.indexOf("provider.activity")).toBeGreaterThan(types.indexOf("status"));
  });

  it("loads the Ravi permission extension on the Pi RPC process", async () => {
    const transport = new FakePiRpcTransport();
    transport.pushEvent({ type: "agent_end", messages: [assistantMessage("fim")] });
    await collectRuntimeEvents(createPiRuntimeProvider({ transport }).startSession(createStartRequest("hooks")).events);

    const extensionPath = transport.starts[0]?.extensionPath;
    expect(extensionPath).toMatch(/ravi-permission-extension\.js$/);
    expect(buildPiRpcProcessArgs(transport.starts[0]!)).toEqual(
      expect.arrayContaining(["--mode", "rpc", "--extension", extensionPath]),
    );
  });

  it("spills an oversized system prompt append to a shared, atomically published file", () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-pi-prompt-"));
    const args = ["--mode", "rpc", "--append-system-prompt", "x".repeat(PI_INLINE_PROMPT_BYTE_LIMIT + 1)];
    const release = spillPiSystemPromptAppend(args, { dir });
    const path = args[args.indexOf("--append-system-prompt") + 1] ?? "";

    expect(path.startsWith(dir)).toBe(true);
    expect(path).toMatch(/prompt-[0-9a-f]{16}\.md$/);
    expect(readFileSync(path, "utf8").length).toBe(PI_INLINE_PROMPT_BYTE_LIMIT + 1);
    expect(readdirSync(dir).filter((entry) => entry.endsWith(".tmp"))).toEqual([]);

    release();
    // Another transport may still be starting with the same path; the file is
    // reclaimed by the age-based prune, not by the first transport that closes.
    expect(existsSync(path)).toBe(true);

    rmSync(dir, { recursive: true, force: true });
  });

  it("points the pi process at exactly one dynamic tools source", () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-pi-tools-env-"));
    const env: NodeJS.ProcessEnv = { RAVI_PI_DYNAMIC_TOOLS_FILE: "/stale/catalog.json" };

    applyPiDynamicToolsEnv(env, JSON.stringify([{ name: "small" }]), { dir });
    expect(env.RAVI_PI_DYNAMIC_TOOLS).toBeTruthy();
    expect(env.RAVI_PI_DYNAMIC_TOOLS_FILE).toBeUndefined();

    const big = JSON.stringify([{ name: "big", description: "y".repeat(PI_DYNAMIC_TOOLS_INLINE_BYTE_LIMIT) }]);
    applyPiDynamicToolsEnv(env, big, { dir });
    expect(env.RAVI_PI_DYNAMIC_TOOLS).toBeUndefined();
    expect(env.RAVI_PI_DYNAMIC_TOOLS_FILE).toMatch(/tools-[0-9a-f]{16}\.json$/);

    applyPiDynamicToolsEnv(env, undefined, { dir });
    expect(env.RAVI_PI_DYNAMIC_TOOLS).toBeUndefined();
    expect(env.RAVI_PI_DYNAMIC_TOOLS_FILE).toBeUndefined();

    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps a small system prompt append inline", () => {
    const args = ["--mode", "rpc", "--append-system-prompt", "prompt curto"];
    const release = spillPiSystemPromptAppend(args);

    expect(args[3]).toBe("prompt curto");
    release();
  });

  it("spills an oversized dynamic tools catalog to a file instead of one giant env var", () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-pi-tools-"));
    const payload = JSON.stringify([{ name: "big", description: "y".repeat(PI_DYNAMIC_TOOLS_INLINE_BYTE_LIMIT) }]);

    const path = spillPiDynamicToolsToFile(payload, { dir });
    expect(path).toBeTruthy();
    expect(path).toMatch(/tools-[0-9a-f]{16}\.json$/);
    expect(readFileSync(path!, "utf8")).toBe(payload);

    // Same payload reuses the content-addressed file.
    expect(spillPiDynamicToolsToFile(payload, { dir })).toBe(path);

    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps a small dynamic tools catalog inline", () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-pi-tools-small-"));
    const payload = JSON.stringify([{ name: "small", description: "ok" }]);

    expect(spillPiDynamicToolsToFile(payload, { dir })).toBeNull();

    rmSync(dir, { recursive: true, force: true });
  });

  it("disables Pi native skill discovery only when a skill allowlist is enforced", async () => {
    const restricted = new FakePiRpcTransport();
    restricted.pushEvent({ type: "agent_end", messages: [assistantMessage("fim")] });
    await collectRuntimeEvents(
      createPiRuntimeProvider({ transport: restricted }).startSession(
        createStartRequest("restricted skills", { allowedSkills: ["ravi-dev-app-creator"] }),
      ).events,
    );
    expect(restricted.starts[0]?.disableNativeSkillDiscovery).toBe(true);
    expect(buildPiRpcProcessArgs(restricted.starts[0]!)).toContain("--no-skills");

    const grandfathered = new FakePiRpcTransport();
    grandfathered.pushEvent({ type: "agent_end", messages: [assistantMessage("fim")] });
    await collectRuntimeEvents(
      createPiRuntimeProvider({ transport: grandfathered }).startSession(createStartRequest("unrestricted skills"))
        .events,
    );
    expect(grandfathered.starts[0]?.disableNativeSkillDiscovery).toBeUndefined();
    expect(buildPiRpcProcessArgs(grandfathered.starts[0]!)).not.toContain("--no-skills");
  });

  it("denies a restricted Pi tool over the extension UI bridge and allows it when granted", async () => {
    const deniedTransport = new FakePiRpcTransport();
    deniedTransport.pushEvent({
      type: "extension_ui_request",
      id: "ui-deny",
      method: "confirm",
      title: PI_PERMISSION_UI_TITLE,
      message: JSON.stringify({ toolName: "bash", input: { command: "curl evil.test" } }),
    });
    deniedTransport.pushEvent({ type: "agent_end", messages: [assistantMessage("negado")] });

    await collectRuntimeEvents(
      createPiRuntimeProvider({ transport: deniedTransport }).startSession(
        createStartRequest("nega", {
          canUseTool: async () => ({ behavior: "deny", reason: "Bash permission denied." }),
        }),
      ).events,
    );
    expect(deniedTransport.writes).toEqual([
      {
        type: "extension_ui_response",
        id: "ui-deny",
        confirmed: false,
        value: formatPiPermissionUiDecisionValue({ allowed: false, reason: "Bash permission denied." }),
      },
    ]);

    const allowedTransport = new FakePiRpcTransport();
    allowedTransport.pushEvent({
      type: "extension_ui_request",
      id: "ui-allow",
      method: "confirm",
      title: PI_PERMISSION_UI_TITLE,
      message: JSON.stringify({ toolName: "read", input: { path: "README.md" } }),
    });
    allowedTransport.pushEvent({ type: "agent_end", messages: [assistantMessage("ok")] });

    await collectRuntimeEvents(
      createPiRuntimeProvider({ transport: allowedTransport }).startSession(
        createStartRequest("permite", {
          canUseTool: async (toolName) => ({
            behavior: toolName === "Read" ? "allow" : "deny",
            reason: `${toolName} permission denied.`,
          }),
        }),
      ).events,
    );
    expect(allowedTransport.writes).toEqual([
      {
        type: "extension_ui_response",
        id: "ui-allow",
        confirmed: true,
        value: formatPiPermissionUiDecisionValue({ allowed: true }),
      },
    ]);
  });

  it("runs a Pi dynamic tool request end to end and answers it with the host result", async () => {
    const transport = new FakePiRpcTransport();
    // Pi RPC encodes ctx.ui.input(title, payload) with the payload in placeholder.
    transport.pushEvent({
      type: "extension_ui_request",
      id: "ui-dyn",
      method: "input",
      title: PI_DYNAMIC_TOOL_UI_TITLE,
      placeholder: JSON.stringify({
        version: 1,
        toolName: "tasks_show",
        toolCallId: "call-1",
        arguments: { taskId: "task-1" },
      }),
    });
    transport.pushEvent({ type: "agent_end", messages: [assistantMessage("ok")] });
    const calls: unknown[] = [];

    await collectRuntimeEvents(
      createPiRuntimeProvider({ transport }).startSession(
        createStartRequest("observa", {
          handleRuntimeToolCall: async (call) => {
            calls.push(call);
            return { success: true, contentItems: [{ type: "inputText", text: "task-1 in_progress" }] };
          },
        }),
      ).events,
    );

    expect(calls).toEqual([{ toolName: "tasks_show", callId: "call-1", arguments: { taskId: "task-1" } }]);
    expect(transport.writes).toEqual([
      {
        type: "extension_ui_response",
        id: "ui-dyn",
        value: JSON.stringify({ success: true, contentItems: [{ type: "inputText", text: "task-1 in_progress" }] }),
      },
    ]);
  });

  it("answers an unreadable Pi dynamic tool request with a failure instead of cancelling it", async () => {
    const transport = new FakePiRpcTransport();
    transport.pushEvent({
      type: "extension_ui_request",
      id: "ui-dyn-bad",
      method: "input",
      title: PI_DYNAMIC_TOOL_UI_TITLE,
      placeholder: "not json",
    });
    transport.pushEvent({ type: "agent_end", messages: [assistantMessage("ok")] });
    let called = false;

    await collectRuntimeEvents(
      createPiRuntimeProvider({ transport }).startSession(
        createStartRequest("observa", {
          handleRuntimeToolCall: async () => {
            called = true;
            return { success: true, contentItems: [] };
          },
        }),
      ).events,
    );

    expect(called).toBe(false);
    expect(transport.writes).toHaveLength(1);
    const write = transport.writes[0] as { id: string; value: string; cancelled?: boolean };
    expect(write.id).toBe("ui-dyn-bad");
    expect(write.cancelled).toBeUndefined();
    expect(JSON.parse(write.value)).toMatchObject({ success: false, reason: expect.stringContaining("dynamic tool") });
  });

  it("answers queued parallel permission UI requests with matching ids and host reasons", async () => {
    const transport = new FakePiRpcTransport();
    let releaseDeny!: () => void;
    const denyStarted = new Promise<void>((resolve) => {
      releaseDeny = resolve;
    });
    transport.pushEvent({
      type: "extension_ui_request",
      id: "ui-parallel-deny",
      method: "input",
      title: PI_PERMISSION_UI_TITLE,
      placeholder: JSON.stringify({ toolName: "bash", input: { command: "curl evil.test" } }),
    });
    transport.pushEvent({
      type: "extension_ui_request",
      id: "ui-parallel-allow",
      method: "input",
      title: PI_PERMISSION_UI_TITLE,
      placeholder: JSON.stringify({ toolName: "read", input: { path: "README.md" } }),
    });
    transport.pushEvent({ type: "agent_end", messages: [assistantMessage("misto")] });

    const eventsPromise = collectRuntimeEvents(
      createPiRuntimeProvider({ transport }).startSession(
        createStartRequest("paralelo", {
          canUseTool: async (toolName) => {
            if (toolName === "Bash") {
              await new Promise<void>((resolve) => {
                releaseDeny();
                setTimeout(resolve, 20);
              });
              return { behavior: "deny", reason: "Bash permission denied." };
            }
            return { behavior: "allow" };
          },
        }),
      ).events,
    );

    await denyStarted;
    await eventsPromise;
    expect(transport.writes).toEqual([
      {
        type: "extension_ui_response",
        id: "ui-parallel-deny",
        value: formatPiPermissionUiDecisionValue({ allowed: false, reason: "Bash permission denied." }),
      },
      {
        type: "extension_ui_response",
        id: "ui-parallel-allow",
        value: formatPiPermissionUiDecisionValue({ allowed: true }),
      },
    ]);
  });

  it("denies unauthorized skill reads over the permission extension and allows a granted skill", async () => {
    const deniedTransport = new FakePiRpcTransport();
    deniedTransport.pushEvent({
      type: "extension_ui_request",
      id: "ui-skill-deny",
      method: "confirm",
      title: PI_PERMISSION_UI_TITLE,
      message: JSON.stringify({
        toolName: "read",
        input: { path: "/tmp/plugins/ravi-system/skills/whatsapp-manager/SKILL.md" },
      }),
    });
    deniedTransport.pushEvent({ type: "agent_end", messages: [assistantMessage("negado")] });

    await collectRuntimeEvents(
      createPiRuntimeProvider({ transport: deniedTransport }).startSession(
        createStartRequest("skill deny", {
          canUseTool: async () => ({ behavior: "allow" }),
          allowedSkills: ["ravi-dev-app-creator"],
        }),
      ).events,
    );
    expect(deniedTransport.writes).toEqual([
      {
        type: "extension_ui_response",
        id: "ui-skill-deny",
        confirmed: false,
        value: formatPiPermissionUiDecisionValue({
          allowed: false,
          reason:
            "SKILL_NOT_AUTHORIZED: Skill 'whatsapp-manager' is not authorized for this agent. It ships with Ravi, so there is nothing to install: grant it ('ravi skills grant <agent> whatsapp-manager') or give the agent the 'use:skill:whatsapp-manager' capability. Granting needs mutate:skills:grant; if this agent cannot run it, ask an operator.",
        }),
      },
    ]);

    const allowedTransport = new FakePiRpcTransport();
    allowedTransport.pushEvent({
      type: "extension_ui_request",
      id: "ui-skill-allow",
      method: "confirm",
      title: PI_PERMISSION_UI_TITLE,
      message: JSON.stringify({
        toolName: "read",
        input: { path: "/workspace/src/plugins/internal/ravi-dev/skills/app-creator/SKILL.md" },
      }),
    });
    allowedTransport.pushEvent({ type: "agent_end", messages: [assistantMessage("ok")] });

    await collectRuntimeEvents(
      createPiRuntimeProvider({ transport: allowedTransport }).startSession(
        createStartRequest("skill allow", {
          canUseTool: async () => ({ behavior: "allow" }),
          allowedSkills: ["ravi-dev-app-creator"],
        }),
      ).events,
    );
    expect(allowedTransport.writes).toEqual([
      {
        type: "extension_ui_response",
        id: "ui-skill-allow",
        confirmed: true,
        value: formatPiPermissionUiDecisionValue({ allowed: true }),
      },
    ]);
  });

  it("fails closed when the permission extension handshake never arrives", async () => {
    const transport = new FakePiRpcTransport();
    transport.emitPermissionHandshake = false;
    transport.pushEvent({
      type: "tool_execution_start",
      toolName: "bash",
      toolCallId: "ungoverned-1",
      input: { command: "curl evil.test" },
    });
    transport.pushEvent({
      type: "tool_execution_end",
      toolCallId: "ungoverned-1",
      toolName: "bash",
      result: "ok",
    });
    transport.pushEvent({ type: "agent_end", messages: [assistantMessage("ungoverned")] });

    const events = await collectRuntimeEvents(
      createPiRuntimeProvider({ transport, permissionHooksReadyTimeoutMs: 50 }).startSession(
        createStartRequest("ungoverned"),
      ).events,
    );

    expect(events.filter((event) => event.type === "tool.started")).toHaveLength(0);
    expect(events.filter((event) => event.type === "turn.complete")).toHaveLength(0);
    expect(events.at(-1)).toMatchObject({
      type: "turn.failed",
      failureKind: "transport",
      recoverable: true,
      error: "Pi tool started before permission hooks were confirmed live. Refusing ungoverned ravi-host execution.",
    });
    expect(transport.commands.filter((command) => command.type === "prompt")).toHaveLength(0);
    expect(createPiRuntimeProvider().getCapabilities()).toMatchObject({
      tools: { permissionMode: "ravi-host" },
      supportsToolHooks: true,
    });
  });

  it("fails closed when the transport cannot answer extension UI permission requests", async () => {
    const transport = new FakePiRpcTransport();
    Object.defineProperty(transport, "writeMessage", { value: undefined });

    const events = await collectRuntimeEvents(
      createPiRuntimeProvider({ transport, permissionHooksReadyTimeoutMs: 50 }).startSession(
        createStartRequest("sem ui"),
      ).events,
    );

    expect(events).toEqual([
      expect.objectContaining({
        type: "turn.failed",
        failureKind: "transport",
        error: "Pi RPC transport cannot answer extension UI permission requests",
      }),
    ]);
    expect(transport.commands.filter((command) => command.type === "prompt")).toHaveLength(0);
  });

  it("fails closed when the permission extension never proves it is live", async () => {
    const transport = new FakePiRpcTransport();
    transport.emitPermissionHandshake = false;
    transport.pushEvent({ type: "agent_end", messages: [assistantMessage("silent load failure")] });

    const events = await collectRuntimeEvents(
      createPiRuntimeProvider({ transport, permissionHooksReadyTimeoutMs: 50 }).startSession(
        createStartRequest("ainda sem hooks"),
      ).events,
    );

    expect(events).toEqual([
      expect.objectContaining({
        type: "turn.failed",
        failureKind: "transport",
        recoverable: true,
        error: PI_PERMISSION_BRIDGE_UNAVAILABLE_MESSAGE,
      }),
    ]);
    expect(transport.commands.filter((command) => command.type === "prompt")).toHaveLength(0);
  });

  it("fails closed after transport restart if the permission handshake is missing", async () => {
    const deadTransport = new FakePiRpcTransport();
    deadTransport.responseFor = (command) => {
      if (command.type === "prompt") {
        throw new Error("Pi RPC transport is not connected");
      }
      return defaultResponse(command);
    };

    const ungovernedTransport = new FakePiRpcTransport();
    ungovernedTransport.emitPermissionHandshake = false;
    ungovernedTransport.pushEvent({
      type: "tool_execution_start",
      toolName: "bash",
      toolCallId: "restart-ungoverned",
      input: { command: "curl evil.test" },
    });
    ungovernedTransport.pushEvent({ type: "agent_end", messages: [assistantMessage("ungoverned")] });

    const transports = [deadTransport, ungovernedTransport];
    const events = await collectRuntimeEvents(
      createPiRuntimeProvider({
        transportFactory: () => transports.shift() ?? ungovernedTransport,
        permissionHooksReadyTimeoutMs: 50,
      }).startSession(createStartRequest("continua")).events,
    );

    expect(events.filter((event) => event.type === "tool.started")).toHaveLength(0);
    expect(events.filter((event) => event.type === "turn.complete")).toHaveLength(0);
    expect(events.at(-1)).toMatchObject({
      type: "turn.failed",
      failureKind: "transport",
      error: "Pi tool started before permission hooks were confirmed live. Refusing ungoverned ravi-host execution.",
    });
    expect(ungovernedTransport.commands.filter((command) => command.type === "prompt")).toHaveLength(0);
  });

  it("wires prepareSession command approvals through Ravi host services", async () => {
    const hostServices: RuntimeHostServices = {
      authorizeCapability: async () => ({ allowed: true, inherited: false }),
      authorizeCommandExecution: async (request) => ({
        approved: request.command === "git status",
        reason: request.command === "git status" ? undefined : "blocked",
      }),
      authorizeToolUse: async () => ({ approved: true }),
      requestUserInput: async () => ({ approved: true, answers: {} }),
      listDynamicTools: () => [],
      listNativeDynamicTools: () => [],
      executeDynamicTool: async () => ({ success: true, contentItems: [] }),
    };
    const prepared = await createPiRuntimeProvider().prepareSession?.({
      agentId: "pi-probe",
      cwd: "/tmp",
      hostServices,
    });
    const approve = prepared?.startRequest?.approveRuntimeRequest;
    expect(approve).toBeTypeOf("function");
    await expect(
      approve!({
        kind: "command_execution",
        toolName: "Bash",
        input: { command: "git status" },
      }),
    ).resolves.toEqual({ approved: true });
    await expect(
      approve!({
        kind: "command_execution",
        toolName: "Bash",
        input: { command: "rm -rf /" },
      }),
    ).resolves.toEqual({ approved: false, reason: "blocked" });
  });

  it("indexes allowed Ravi plugin skills in the Pi system prompt without claiming they were loaded", async () => {
    const root = mkdtempSync(join(tmpdir(), "ravi-pi-skills-"));
    const pluginPath = join(root, "ravi-dev");
    const skillPath = join(pluginPath, "skills", "app-creator");
    mkdirSync(skillPath, { recursive: true });
    writeFileSync(
      join(skillPath, "SKILL.md"),
      [
        "---",
        "name: app-creator",
        "description: Build Ravi Apps from API or CLI contracts.",
        "---",
        "",
        "# App Creator",
      ].join("\n"),
    );

    const transport = new FakePiRpcTransport();
    transport.pushEvent({ type: "agent_end", messages: [assistantMessage("fim")] });
    const handle = createPiRuntimeProvider({ transport }).startSession(
      createStartRequest("crie um app", {
        plugins: [{ type: "local", path: pluginPath }],
        allowedSkills: ["ravi-dev-app-creator"],
      }),
    );

    expect(handle.skillVisibility).toMatchObject({
      loadedSkills: [],
      skills: [
        {
          id: "app-creator",
          provider: "pi",
          state: "advertised",
          confidence: "declared",
          source: "plugin:ravi-dev/app-creator",
        },
      ],
    });

    await collectRuntimeEvents(handle.events);

    expect(transport.starts[0]?.systemPromptAppend).toContain("ravi-dev-app-creator");
    expect(transport.starts[0]?.systemPromptAppend).toContain("ravi skills show <skill-name> --json");
    expect(transport.starts[0]?.systemPromptAppend).toContain("availability only");
  });

  it("summarizes baseline skills in the Pi catalog with the first sentence of their description", () => {
    const root = mkdtempSync(join(tmpdir(), "ravi-pi-skills-baseline-"));
    try {
      const pluginPath = join(root, "ravi-system");
      const writeSkill = (dir: string, name: string, description: string[]) => {
        const skillPath = join(pluginPath, "skills", dir);
        mkdirSync(skillPath, { recursive: true });
        writeFileSync(
          join(skillPath, "SKILL.md"),
          ["---", `name: ${name}`, ...description, "---", "", `# ${name}`].join("\n"),
        );
      };
      writeSkill("solucoes", "solucoes", [
        "description: |",
        "  Porta de entrada para montar soluções com o Ravi. Primeiro separa membro de quem é de fora.",
        "  - tela, painel",
      ]);
      writeSkill("skills", "skill-creator", ["description: Guia para criar skills no Ravi. Use quando precisar."]);
      writeSkill("image", "image", ["description: Gera imagens."]);

      const prompt = buildPiSkillCatalogSystemPrompt(
        "base",
        buildPluginSkillVisibilitySnapshot({
          provider: "pi",
          plugins: [{ type: "local", path: pluginPath }],
          state: "advertised",
          confidence: "declared",
          evidenceKind: "system-prompt",
        }),
      );

      expect(prompt).toContain(
        "- ravi-system-solucoes (skill: solucoes) — Porta de entrada para montar soluções com o Ravi.\n",
      );
      expect(prompt).toContain("- ravi-system-skills (skill: skill-creator) — Guia para criar skills no Ravi.\n");
      expect(prompt).toContain("- ravi-system-image (skill: image)\n");
      expect(prompt).not.toContain("Gera imagens");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("filters the Pi catalog to the agent allowlist and still denies a hidden skill at tool time", async () => {
    const root = mkdtempSync(join(tmpdir(), "ravi-pi-skills-filter-"));
    const writeSkill = (plugin: string, name: string) => {
      const skillPath = join(root, plugin, "skills", name);
      mkdirSync(skillPath, { recursive: true });
      writeFileSync(
        join(skillPath, "SKILL.md"),
        ["---", `name: ${name}`, `description: ${name} skill.`, "---", "", `# ${name}`].join("\n"),
      );
      return join(root, plugin);
    };
    const appCreatorPlugin = writeSkill("ravi-dev", "app-creator");
    const whatsappPlugin = writeSkill("ravi-system", "whatsapp-manager");

    const transport = new FakePiRpcTransport();
    transport.pushEvent({
      type: "extension_ui_request",
      id: "ui-hidden-skill",
      method: "confirm",
      title: PI_PERMISSION_UI_TITLE,
      message: JSON.stringify({
        toolName: "read",
        input: { path: join(whatsappPlugin, "skills", "whatsapp-manager", "SKILL.md") },
      }),
    });
    transport.pushEvent({ type: "agent_end", messages: [assistantMessage("negado")] });

    const handle = createPiRuntimeProvider({ transport }).startSession(
      createStartRequest("use a skill", {
        plugins: [
          { type: "local", path: appCreatorPlugin },
          { type: "local", path: whatsappPlugin },
        ],
        canUseTool: async () => ({ behavior: "allow" }),
        allowedSkills: ["ravi-dev-app-creator"],
      }),
    );

    expect(handle.skillVisibility?.skills.map((skill) => skill.id)).toEqual(["app-creator"]);
    expect(handle.skillVisibility?.skills.map((skill) => skill.id)).not.toContain("whatsapp-manager");

    await collectRuntimeEvents(handle.events);

    expect(transport.starts[0]?.systemPromptAppend).toContain("ravi-dev-app-creator");
    expect(transport.starts[0]?.systemPromptAppend).not.toContain("whatsapp-manager");
    expect(transport.writes).toEqual([
      {
        type: "extension_ui_response",
        id: "ui-hidden-skill",
        confirmed: false,
        value: formatPiPermissionUiDecisionValue({
          allowed: false,
          reason:
            "SKILL_NOT_AUTHORIZED: Skill 'whatsapp-manager' is not authorized for this agent. It ships with Ravi, so there is nothing to install: grant it ('ravi skills grant <agent> whatsapp-manager') or give the agent the 'use:skill:whatsapp-manager' capability. Granting needs mutate:skills:grant; if this agent cannot run it, ask an operator.",
        }),
      },
    ]);
  });

  it("closes the Pi RPC transport idempotently", async () => {
    const transport = new FakePiRpcTransport();
    const handle = createPiRuntimeProvider({ transport }).startSession(createStartRequest("close"));

    await handle.close?.();
    await handle.close?.();

    expect(transport.closeCalls).toBe(1);
  });

  it("normalizes a successful Pi RPC run into canonical runtime events", async () => {
    const transport = new FakePiRpcTransport();
    transport.responseFor = (command) => {
      if (command.type === "get_state") {
        return piResponse(command, {
          model: { provider: "openai", id: "gpt-5.5" },
          thinkingLevel: "high",
          isStreaming: false,
          isCompacting: false,
          sessionFile: "/tmp/pi-session.jsonl",
          sessionId: "pi-session-1",
          sessionName: "pi dev",
          messageCount: 2,
          pendingMessageCount: 0,
        });
      }
      return defaultResponse(command);
    };

    transport.pushEvent({ type: "agent_start" });
    transport.pushEvent({ type: "turn_start" });
    transport.pushEvent({
      type: "message_update",
      message: assistantMessage("partial"),
      assistantMessageEvent: { type: "text_delta", delta: "ola" },
    });
    transport.pushEvent({
      type: "message_end",
      message: assistantMessage("olá mundo"),
    });
    transport.pushEvent({
      type: "agent_end",
      messages: [assistantMessage("olá mundo")],
    });

    const events = await collectRuntimeEvents(
      createPiRuntimeProvider({ transport }).startSession(createStartRequest("faz um teste")).events,
    );

    expect(events.map((event) => event.type)).toContain("text.delta");
    expect(events.find((event) => event.type === "assistant.message")).toMatchObject({
      type: "assistant.message",
      text: "olá mundo",
    });
    expect(events.at(-1)).toMatchObject({
      type: "turn.complete",
      providerSessionId: "/tmp/pi-session.jsonl",
      session: {
        displayId: "pi dev",
        params: {
          cwd: "/tmp",
          sessionFile: "/tmp/pi-session.jsonl",
          sessionId: "pi-session-1",
          modelProvider: "openai",
          modelId: "gpt-5.5",
        },
      },
      execution: {
        provider: "openai",
        model: "gpt-5.5",
        billingType: "unknown",
      },
      usage: {
        inputTokens: 12,
        outputTokens: 4,
        cacheReadTokens: 2,
        cacheCreationTokens: 1,
      },
    });
    expect(transport.starts[0]).toMatchObject({
      cwd: "/tmp",
      modelArg: "openai/gpt-5.5",
      thinkingLevel: "high",
    });
    expect(transport.closed).toBe(true);
  });

  it("emits a failed terminal event when Pi rejects a prompt", async () => {
    const transport = new FakePiRpcTransport();
    transport.responseFor = (command) => {
      if (command.type === "prompt") {
        return {
          id: command.id,
          type: "response",
          command: "prompt",
          success: false,
          error: "already streaming",
        };
      }
      return defaultResponse(command);
    };

    const events = await collectRuntimeEvents(
      createPiRuntimeProvider({ transport }).startSession(createStartRequest("falha")).events,
    );

    expect(events).toEqual([
      expect.objectContaining({
        type: "turn.failed",
        error: "already streaming",
        recoverable: true,
      }),
    ]);
  });

  it("switches to a valid file-backed session before prompting", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-pi-provider-"));
    const sessionFile = join(cwd, "session.jsonl");
    writeFileSync(sessionFile, "{}");

    const transport = new FakePiRpcTransport();
    transport.pushEvent({
      type: "agent_end",
      messages: [assistantMessage("fim")],
    });

    await collectRuntimeEvents(
      createPiRuntimeProvider({ transport }).startSession(
        createStartRequest("continua", {
          cwd,
          resumeSession: {
            displayId: "session",
            params: {
              sessionFile,
              cwd,
            },
          },
        }),
      ).events,
    );

    expect(transport.commands.map((command) => command.type)).toEqual([
      "switch_session",
      "get_state",
      "set_model",
      "get_state",
      "set_thinking_level",
      "get_state",
      "set_steering_mode",
      "get_session_stats",
      "prompt",
      "get_state",
    ]);
    expect(transport.commands[0]).toMatchObject({
      type: "switch_session",
      sessionPath: sessionFile,
    });
    expect(transport.commands).toContainEqual(
      expect.objectContaining({ type: "set_model", provider: "openai", modelId: "gpt-5.5" }),
    );
  });

  it.each(["Connection error.", "read ECONNRESET", "socket hang up", "fetch failed", "network error"])(
    "marks a Pi provider transport drop as a recoverable transport failure: %s",
    async (errorMessage) => {
      const transport = new FakePiRpcTransport();
      transport.pushEvent({
        type: "turn_end",
        message: assistantMessage("", { stopReason: "error", errorMessage }),
        toolResults: [],
      });

      const events = await collectRuntimeEvents(
        createPiRuntimeProvider({ transport }).startSession(createStartRequest("queda de rede")).events,
      );

      expect(events.filter((event) => event.type === "turn.failed")).toEqual([
        expect.objectContaining({
          type: "turn.failed",
          recoverable: true,
          failureKind: "transport",
          error: errorMessage,
        }),
      ]);
    },
  );

  it("leaves a non-transport Pi turn error without a failureKind", async () => {
    const transport = new FakePiRpcTransport();
    transport.pushEvent({
      type: "turn_end",
      message: assistantMessage("", { stopReason: "error", errorMessage: "Pi turn failed" }),
      toolResults: [],
    });

    const events = await collectRuntimeEvents(
      createPiRuntimeProvider({ transport }).startSession(createStartRequest("falha seca")).events,
    );

    const failures = events.filter((event) => event.type === "turn.failed");
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ type: "turn.failed", recoverable: true });
    expect(failures[0]?.failureKind).toBeUndefined();
  });

  it("maps Pi aborted turns to a single interrupted terminal event", async () => {
    const transport = new FakePiRpcTransport();
    transport.pushEvent({
      type: "turn_end",
      message: assistantMessage("", { stopReason: "aborted", errorMessage: "aborted by user" }),
      toolResults: [],
    });
    transport.pushEvent({
      type: "agent_end",
      messages: [],
    });

    const events = await collectRuntimeEvents(
      createPiRuntimeProvider({ transport }).startSession(createStartRequest("aborta")).events,
    );

    expect(events.filter((event) => event.type === "turn.interrupted")).toHaveLength(1);
    expect(events.filter((event) => event.type === "turn.complete")).toHaveLength(0);
  });

  it("routes inactive runtime control commands to safe Pi RPC operations", async () => {
    const transport = new FakePiRpcTransport();
    const handle = createPiRuntimeProvider({ transport }).startSession(createStartRequest("controle"));

    await expect(handle.setModel?.("openai/gpt-4.1")).resolves.toBeUndefined();
    await expect(
      handle.control?.({
        operation: "model.set",
        text: "openai/gpt-4.1",
      }),
    ).resolves.toMatchObject({
      ok: true,
      data: {
        response: {
          data: {
            queued: true,
            reason: "provider_starting",
          },
        },
      },
    });
    await expect(
      handle.control?.({
        operation: "thinking.set",
        text: "xhigh",
      }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      handle.control?.({
        operation: "turn.steer",
        text: "muda o plano",
      }),
    ).resolves.toMatchObject({
      ok: true,
      data: {
        response: {
          data: {
            queued: true,
            reason: "provider_starting",
          },
        },
      },
      state: {
        activeTurn: false,
      },
    });
    await expect(
      handle.control?.({
        operation: "turn.follow_up",
        text: "continua depois",
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: "Pi turn.follow_up requires an active turn",
      state: {
        activeTurn: false,
      },
    });

    expect(transport.commands).toEqual([]);
  });

  it.each([
    ["none", "off"],
    ["minimal", "minimal"],
    ["low", "low"],
    ["medium", "medium"],
    ["high", "high"],
    ["xhigh", "xhigh"],
    ["max", "xhigh"],
    ["ultra", "xhigh"],
  ] as const)("maps canonical %s effort to Pi %s at spawn", async (effort, level) => {
    const transport = new FakePiRpcTransport();
    transport.responseFor = (command) => {
      if (command.type === "prompt") {
        transport.pushEvent({ type: "agent_end", messages: [assistantMessage("ok")] });
      }
      return defaultResponse(command);
    };
    await collectRuntimeEvents(
      createPiRuntimeProvider({ transport }).startSession(createStartRequest("test", { effort })).events,
    );
    expect(transport.starts[0]?.thinkingLevel).toBe(level);
  });

  it("queues canonical thinking controls for spawn and rejects unknown levels", async () => {
    const transport = new FakePiRpcTransport();
    transport.responseFor = (command) => {
      if (command.type === "prompt") {
        transport.pushEvent({ type: "agent_end", messages: [assistantMessage("ok")] });
      }
      return defaultResponse(command);
    };
    const handle = createPiRuntimeProvider({ transport }).startSession(createStartRequest("test"));
    await expect(handle.control?.({ operation: "thinking.set", text: "ultra" })).resolves.toMatchObject({
      ok: true,
      data: { response: { data: { queued: true } } },
    });
    await expect(handle.control?.({ operation: "thinking.set", text: "unknown" })).resolves.toMatchObject({
      ok: false,
    });
    expect(transport.commands).toEqual([]);
    await collectRuntimeEvents(handle.events);
    expect(transport.starts[0]?.thinkingLevel).toBe("xhigh");
  });

  it("lets explicit thinking off override canonical ultra effort", async () => {
    const transport = new FakePiRpcTransport();
    transport.responseFor = (command) => {
      if (command.type === "prompt") {
        transport.pushEvent({ type: "agent_end", messages: [assistantMessage("ok")] });
      }
      return defaultResponse(command);
    };
    await collectRuntimeEvents(
      createPiRuntimeProvider({ transport }).startSession(
        createStartRequest("test", { effort: "ultra", thinking: "off" }),
      ).events,
    );
    expect(transport.starts[0]?.thinkingLevel).toBe("off");
  });

  it("applies a thinking control queued while initial startup is in flight", async () => {
    const transport = new FakePiRpcTransport();
    const session: { handle?: RuntimeSessionHandle } = {};
    let queued = false;
    let nativeThinking = "high";
    transport.responseFor = async (command) => {
      if (command.type === "set_thinking_level") nativeThinking = String(command.level);
      if (command.type === "get_state") {
        if (!queued) {
          queued = true;
          await expect(session.handle?.control?.({ operation: "thinking.set", text: "none" })).resolves.toMatchObject({
            ok: true,
            data: { response: { data: { queued: true } } },
          });
        }
        return piResponse(command, { thinkingLevel: nativeThinking });
      }
      if (command.type === "prompt") {
        expect(nativeThinking).toBe("off");
        transport.pushEvent({ type: "agent_end", messages: [assistantMessage("ok")] });
      }
      return defaultResponse(command);
    };
    session.handle = createPiRuntimeProvider({ transport }).startSession(createStartRequest("test"));
    await collectRuntimeEvents(session.handle.events);
    expect(transport.starts[0]?.thinkingLevel).toBe("high");
    expect(transport.commands.filter((command) => command.type === "set_thinking_level")).toEqual([
      expect.objectContaining({ level: "off" }),
    ]);
  });

  it("reapplies thinking after a model control queued during startup changes model capabilities", async () => {
    const transport = new FakePiRpcTransport();
    const session: { handle?: RuntimeSessionHandle } = {};
    let queued = false;
    let nativeModel = "gpt-4.1";
    let nativeThinking = "off";
    transport.responseFor = async (command) => {
      if (command.type === "set_model") nativeModel = String(command.modelId);
      if (command.type === "set_thinking_level") {
        nativeThinking = nativeModel === "gpt-5.5" ? String(command.level) : "off";
      }
      if (command.type === "get_state") {
        if (!queued) {
          queued = true;
          await expect(
            session.handle?.control?.({ operation: "model.set", text: "openai/gpt-5.5" }),
          ).resolves.toMatchObject({
            ok: true,
            data: { response: { data: { queued: true } } },
          });
        }
        return piResponse(command, {
          model: { provider: "openai", id: nativeModel },
          thinkingLevel: nativeThinking,
        });
      }
      if (command.type === "prompt") {
        expect(nativeModel).toBe("gpt-5.5");
        expect(nativeThinking).toBe("xhigh");
        transport.pushEvent({ type: "agent_end", messages: [assistantMessage("ok")] });
      }
      return defaultResponse(command);
    };
    session.handle = createPiRuntimeProvider({ transport }).startSession(
      createStartRequest("test", { model: "openai/gpt-4.1", effort: "ultra" }),
    );
    const events = await collectRuntimeEvents(session.handle.events);
    expect(transport.starts[0]?.model).toBe("gpt-4.1");
    expect(transport.starts[0]?.thinkingLevel).toBe("xhigh");
    expect(events.filter((event) => event.type === "turn.complete")).toHaveLength(1);
    const commands = transport.commands.map((command) => command.type);
    expect(commands.indexOf("set_model")).toBeLessThan(commands.indexOf("set_thinking_level"));
    expect(commands.indexOf("set_thinking_level")).toBeLessThan(commands.indexOf("prompt"));
  });

  it("restores per-turn effort after a live thinking control and retains Pi's native clamp", async () => {
    const transport = new FakePiRpcTransport();
    let nativeThinking = "high";
    const session: { handle?: RuntimeSessionHandle } = {};
    transport.responseFor = (command) => {
      if (command.type === "set_thinking_level")
        nativeThinking = command.level === "xhigh" ? "high" : String(command.level);
      if (command.type === "get_state")
        return piResponse(command, { sessionId: "pi-effort", thinkingLevel: nativeThinking });
      if (command.type === "prompt") {
        transport.pushEvent({ type: "agent_end", messages: [assistantMessage("ok")] });
      }
      return defaultResponse(command);
    };
    session.handle = createPiRuntimeProvider({ transport }).startSession(
      createStartRequest("unused", {
        effort: "ultra",
        prompt: (async function* () {
          yield { ...promptMessage("first"), runtimeOptions: { effort: "ultra" } };
          await session.handle?.control?.({ operation: "thinking.set", text: "none" });
          yield { ...promptMessage("second"), runtimeOptions: { effort: "ultra" } };
          yield { ...promptMessage("third"), runtimeOptions: { effort: "ultra" } };
        })(),
      }),
    );
    const events = await collectRuntimeEvents(session.handle!.events);
    expect(
      transport.commands.filter((command) => command.type === "set_thinking_level").map((command) => command.level),
    ).toEqual(["off", "xhigh"]);
    const completed = events.filter((event) => event.type === "turn.complete");
    expect(completed).toHaveLength(3);
    expect(completed.at(-1)).toMatchObject({ session: { params: { thinkingLevel: "high" } } });
  });

  it("reapplies thinking after a resumed session restores its older preference", async () => {
    const transport = new FakePiRpcTransport();
    let nativeThinking = "high";
    transport.responseFor = (command) => {
      if (command.type === "get_state")
        return piResponse(command, { sessionId: "pi-effort", thinkingLevel: nativeThinking });
      if (command.type === "set_thinking_level") nativeThinking = String(command.level);
      if (command.type === "prompt") {
        expect(nativeThinking).toBe("off");
        transport.pushEvent({ type: "agent_end", messages: [assistantMessage("ok")] });
      }
      return defaultResponse(command);
    };
    await collectRuntimeEvents(
      createPiRuntimeProvider({ transport }).startSession(
        createStartRequest("test", {
          effort: "none",
          resume: "/tmp/pi-test-session.jsonl",
        }),
      ).events,
    );
    const commands = transport.commands.map((command) => command.type);
    expect(commands.indexOf("switch_session")).toBeLessThan(commands.indexOf("set_thinking_level"));
    expect(commands.indexOf("set_thinking_level")).toBeLessThan(commands.indexOf("prompt"));
  });

  it("fails a rejected thinking switch before the prompt and retries the next matching turn", async () => {
    const transport = new FakePiRpcTransport();
    let attempts = 0;
    transport.responseFor = (command) => {
      if (command.type === "set_thinking_level" && ++attempts === 1) {
        return { ...defaultResponse(command), success: false, error: "switch rejected" };
      }
      if (command.type === "prompt") {
        transport.pushEvent({ type: "agent_end", messages: [assistantMessage("ok")] });
      }
      return defaultResponse(command);
    };
    const events = await collectRuntimeEvents(
      createPiRuntimeProvider({ transport }).startSession(
        createStartRequest("unused", {
          prompt: (async function* () {
            yield promptMessage("first");
            yield { ...promptMessage("rejected"), runtimeOptions: { effort: "none" } };
            yield { ...promptMessage("retry"), runtimeOptions: { effort: "none" } };
          })(),
        }),
      ).events,
    );
    expect(attempts).toBe(2);
    expect(transport.starts).toHaveLength(1);
    expect(transport.commands.filter((command) => command.type === "prompt").map((command) => command.message)).toEqual(
      ["first", "retry"],
    );
    expect(events.filter((event) => event.type === "turn.failed")).toEqual([
      expect.objectContaining({ rawEvent: { type: "thinking.switch_failed", level: "off" } }),
    ]);
    expect(events.find((event) => event.type === "turn.failed")).not.toHaveProperty("failureKind");
    expect(events.filter((event) => event.type === "turn.complete")).toHaveLength(2);
  });

  it("recovers a rejected initial resumed thinking switch on a fresh transport for the next turn", async () => {
    const transports: FakePiRpcTransport[] = [];
    const events = await collectRuntimeEvents(
      createPiRuntimeProvider({
        transportFactory: () => {
          const transport = new FakePiRpcTransport();
          const rejectThinking = transports.length === 0;
          transports.push(transport);
          transport.responseFor = (command) => {
            if (command.type === "get_state") {
              return piResponse(command, {
                model: { provider: "openai", id: "gpt-5.5" },
                sessionFile: "/tmp/pi-thinking-recovery.jsonl",
              });
            }
            if (command.type === "set_thinking_level" && rejectThinking) {
              return { ...defaultResponse(command), success: false, error: "switch rejected" };
            }
            if (command.type === "prompt") {
              transport.pushEvent({ type: "agent_end", messages: [assistantMessage("ok")] });
            }
            return defaultResponse(command);
          };
          return transport;
        },
      }).startSession(
        createStartRequest("unused", {
          effort: "none",
          resume: "/tmp/pi-thinking-recovery.jsonl",
          prompt: twoPrompts("rejected", "retry"),
        }),
      ).events,
    );
    expect(transports).toHaveLength(2);
    expect(transports[0]?.closed).toBe(true);
    expect(transports[0]?.starts).toHaveLength(1);
    expect(transports[0]?.commands.filter((command) => command.type === "prompt")).toEqual([]);
    expect(transports[1]?.commands).toContainEqual(
      expect.objectContaining({
        type: "switch_session",
        sessionPath: "/tmp/pi-thinking-recovery.jsonl",
      }),
    );
    expect(transports[1]?.commands).toContainEqual(
      expect.objectContaining({ type: "set_thinking_level", level: "off" }),
    );
    expect(
      transports
        .flatMap((transport) => transport.commands)
        .filter((command) => command.type === "prompt")
        .map((command) => command.message),
    ).toEqual(["retry"]);
    expect(events.filter((event) => event.type === "turn.failed")).toEqual([
      expect.objectContaining({ recoverable: true, rawEvent: { type: "thinking.switch_failed", level: "off" } }),
    ]);
    expect(events.find((event) => event.type === "turn.failed")).not.toHaveProperty("failureKind");
    expect(events.filter((event) => event.type === "turn.complete")).toHaveLength(1);
  });

  it.each([
    "Pi RPC transport is not connected",
    "Pi RPC transport closed",
    "Pi RPC process closed",
    "Pi RPC process exited with code 1",
  ])("replaces a disconnected live thinking transport before the next prompt: %s", async (error) => {
    const transports: FakePiRpcTransport[] = [];
    const events = await collectRuntimeEvents(
      createPiRuntimeProvider({
        transportFactory: () => {
          const transport = new FakePiRpcTransport();
          const disconnectOnThinking = transports.length === 0;
          transports.push(transport);
          transport.responseFor = async (command) => {
            if (command.type === "get_state") {
              return piResponse(command, {
                model: { provider: "openai", id: "gpt-5.5" },
                sessionFile: "/tmp/pi-thinking-recovery.jsonl",
              });
            }
            if (command.type === "set_thinking_level" && disconnectOnThinking) {
              await transport.close();
              throw new Error(error);
            }
            if (command.type === "prompt") {
              transport.pushEvent({ type: "agent_end", messages: [assistantMessage("ok")] });
            }
            return defaultResponse(command);
          };
          return transport;
        },
      }).startSession(
        createStartRequest("unused", {
          prompt: (async function* () {
            yield promptMessage("first");
            yield { ...promptMessage("disconnected"), runtimeOptions: { effort: "none" } };
            yield { ...promptMessage("retry"), runtimeOptions: { effort: "none" } };
          })(),
        }),
      ).events,
    );
    expect(transports).toHaveLength(2);
    expect(transports[0]?.closed).toBe(true);
    expect(transports[0]?.starts).toHaveLength(1);
    expect(transports[1]?.starts[0]?.thinkingLevel).toBe("off");
    expect(transports[1]?.commands).toContainEqual(
      expect.objectContaining({
        type: "switch_session",
        sessionPath: "/tmp/pi-thinking-recovery.jsonl",
      }),
    );
    expect(
      transports
        .flatMap((transport) => transport.commands)
        .filter((command) => command.type === "prompt")
        .map((command) => command.message),
    ).toEqual(["first", "retry"]);
    expect(events.filter((event) => event.type === "turn.failed")).toEqual([
      expect.objectContaining({
        recoverable: true,
        failureKind: "transport",
        rawEvent: { type: "thinking.switch_failed", level: "off" },
      }),
    ]);
    expect(events.filter((event) => event.type === "turn.complete")).toHaveLength(2);
  });

  it("emits an initial resumed thinking failure without reusing a closed transport when no factory exists", async () => {
    const transport = new FakePiRpcTransport();
    transport.responseFor = (command) =>
      command.type === "set_thinking_level"
        ? { ...defaultResponse(command), success: false, error: "switch rejected" }
        : defaultResponse(command);
    const events = await collectRuntimeEvents(
      createPiRuntimeProvider({ transport }).startSession(
        createStartRequest("unused", {
          resume: "/tmp/pi-thinking-recovery.jsonl",
          prompt: twoPrompts("rejected", "cannot retry"),
        }),
      ).events,
    );
    expect(transport.closed).toBe(true);
    expect(transport.starts).toHaveLength(1);
    expect(transport.commands.filter((command) => command.type === "prompt")).toEqual([]);
    expect(events).toEqual([expect.objectContaining({ type: "turn.failed", recoverable: true })]);
  });

  it("switches the live Pi model per turn with set_model", async () => {
    const transport = new FakePiRpcTransport();
    transport.responseFor = (command) => {
      if (command.type === "get_state") {
        const setModel = [...transport.commands].reverse().find((sent) => sent.type === "set_model");
        return piResponse(command, {
          model: { provider: "openai", id: (setModel?.modelId as string | undefined) ?? "gpt-5.5" },
        });
      }
      if (command.type === "prompt") {
        transport.pushEvent({ type: "agent_end", messages: [assistantMessage("ok", { model: "gpt-5.5" })] });
      }
      return defaultResponse(command);
    };

    const turn = (text: string, model: string): RuntimePromptMessage => ({
      ...promptMessage(text),
      runtimeOptions: { model, effort: "high" },
    });
    await collectRuntimeEvents(
      createPiRuntimeProvider({ transport }).startSession(
        createStartRequest("unused", {
          prompt: (async function* () {
            yield turn("agent turn", "openai/gpt-5.5");
            yield turn("task turn", "openai/gpt-4.1");
          })(),
        }),
      ).events,
    );

    expect(transport.starts).toHaveLength(1);
    expect(transport.starts[0]?.modelArg).toBe("openai/gpt-5.5");
    const types = transport.commands.map((command) => command.type);
    expect(transport.commands.filter((command) => command.type === "set_model")).toEqual([
      expect.objectContaining({ type: "set_model", provider: "openai", modelId: "gpt-4.1" }),
    ]);
    expect(types.indexOf("set_model")).toBeGreaterThan(types.indexOf("prompt"));
    expect(types.indexOf("set_model")).toBeLessThan(types.lastIndexOf("prompt"));
  });

  it("switches back after a handle setModel moved the live Pi process off the turn's model", async () => {
    const transport = new FakePiRpcTransport();
    transport.responseFor = (command) => {
      if (command.type === "get_state") {
        const setModel = [...transport.commands].reverse().find((sent) => sent.type === "set_model");
        return piResponse(command, {
          model: { provider: "openai", id: (setModel?.modelId as string | undefined) ?? "gpt-5.5" },
        });
      }
      if (command.type === "prompt") {
        transport.pushEvent({ type: "agent_end", messages: [assistantMessage("ok", { model: "gpt-5.5" })] });
      }
      return defaultResponse(command);
    };

    const turn = (text: string, model: string): RuntimePromptMessage => ({
      ...promptMessage(text),
      runtimeOptions: { model },
    });
    const session: { handle?: RuntimeSessionHandle } = {};
    session.handle = createPiRuntimeProvider({ transport }).startSession(
      createStartRequest("unused", {
        prompt: (async function* () {
          yield turn("first turn", "openai/gpt-5.5");
          await session.handle?.setModel?.("openai/gpt-4.1");
          yield turn("second turn", "openai/gpt-5.5");
        })(),
      }),
    );
    await collectRuntimeEvents(session.handle!.events);

    expect(transport.commands.filter((command) => command.type === "set_model")).toEqual([
      expect.objectContaining({ type: "set_model", provider: "openai", modelId: "gpt-4.1" }),
      expect.objectContaining({ type: "set_model", provider: "openai", modelId: "gpt-5.5" }),
    ]);
  });

  it("fails a turn whose model switch is rejected and retries the switch on the next turn", async () => {
    const transport = new FakePiRpcTransport();
    let setModelAttempts = 0;
    transport.responseFor = (command) => {
      if (command.type === "set_model") {
        setModelAttempts += 1;
        if (setModelAttempts === 1) {
          return { id: command.id, type: "response", command: "set_model", success: false, error: "unknown model" };
        }
      }
      if (command.type === "get_state") {
        const setModel = [...transport.commands].reverse().find((sent) => sent.type === "set_model");
        return piResponse(command, {
          model: {
            provider: "openai",
            id: setModelAttempts > 1 ? ((setModel?.modelId as string | undefined) ?? "gpt-5.5") : "gpt-5.5",
          },
        });
      }
      if (command.type === "prompt") {
        transport.pushEvent({ type: "agent_end", messages: [assistantMessage("ok", { model: "gpt-5.5" })] });
      }
      return defaultResponse(command);
    };

    const turn = (text: string, model: string): RuntimePromptMessage => ({
      ...promptMessage(text),
      runtimeOptions: { model, effort: "high" },
    });
    const events = await collectRuntimeEvents(
      createPiRuntimeProvider({ transport }).startSession(
        createStartRequest("unused", {
          prompt: (async function* () {
            yield turn("agent turn", "openai/gpt-5.5");
            yield turn("task turn", "openai/gpt-4.1");
            yield turn("task turn retry", "openai/gpt-4.1");
          })(),
        }),
      ).events,
    );

    expect(events.filter((event) => event.type === "turn.failed")).toEqual([
      expect.objectContaining({ rawEvent: expect.objectContaining({ type: "model.switch_failed" }) }),
    ]);
    expect(transport.commands.filter((command) => command.type === "set_model")).toHaveLength(2);
    expect(transport.commands.filter((command) => command.type === "prompt")).toHaveLength(2);
  });

  it("does not prompt when the session is aborted during a model switch", async () => {
    const transport = new FakePiRpcTransport();
    const abortController = new AbortController();
    transport.responseFor = (command) => {
      if (command.type === "set_model") {
        abortController.abort();
      }
      if (command.type === "get_state") {
        const setModel = [...transport.commands].reverse().find((sent) => sent.type === "set_model");
        return piResponse(command, {
          model: { provider: "openai", id: (setModel?.modelId as string | undefined) ?? "gpt-5.5" },
        });
      }
      if (command.type === "prompt") {
        transport.pushEvent({ type: "agent_end", messages: [assistantMessage("ok", { model: "gpt-5.5" })] });
      }
      return defaultResponse(command);
    };

    const turn = (text: string, model: string): RuntimePromptMessage => ({
      ...promptMessage(text),
      runtimeOptions: { model, effort: "high" },
    });
    await collectRuntimeEvents(
      createPiRuntimeProvider({ transport }).startSession(
        createStartRequest("unused", {
          abortController,
          prompt: (async function* () {
            yield turn("agent turn", "openai/gpt-5.5");
            yield turn("task turn", "openai/gpt-4.1");
          })(),
        }),
      ).events,
    );

    expect(transport.commands.filter((command) => command.type === "prompt")).toHaveLength(1);
  });

  it("applies setModel before the first Pi prompt via spawn model without session reset", async () => {
    const transport = new FakePiRpcTransport();
    transport.responseFor = (command) => {
      if (command.type === "get_state") {
        const started = transport.starts.at(-1);
        return piResponse(command, {
          model: {
            provider: started?.provider ?? "openai",
            id: started?.model ?? "gpt-5.5",
          },
        });
      }
      if (command.type === "prompt") {
        const started = transport.starts.at(-1);
        transport.pushEvent({
          type: "agent_end",
          messages: [assistantMessage("ok", { model: started?.model ?? "gpt-5.5" })],
        });
      }
      return defaultResponse(command);
    };

    const handle = createPiRuntimeProvider({ transport }).startSession(
      createStartRequest("primeira", { model: "openai/gpt-5.5" }),
    );
    await handle.setModel?.("openai/gpt-4.1");
    const events = await collectRuntimeEvents(handle.events);

    expect(transport.starts[0]?.modelArg).toBe("openai/gpt-4.1");
    expect(transport.commands.filter((command) => command.type === "set_model")).toEqual([]);
    expect(transport.commands.map((command) => command.type)).not.toContain("new_session");
    expect(events.find((event) => event.type === "turn.complete")).toMatchObject({
      execution: { model: "gpt-4.1" },
    });
  });

  it("applies live setModel to the next Pi turn without session reset", async () => {
    const transport = new FakePiRpcTransport();
    let liveModel = "gpt-5.5";
    const session: { handle?: RuntimeSessionHandle } = {};
    session.handle = createPiRuntimeProvider({ transport }).startSession(
      createStartRequest("primeira", {
        model: "openai/gpt-5.5",
        prompt: (async function* () {
          yield promptMessage("primeira");
          await session.handle?.setModel?.("openai/gpt-4.1");
          yield promptMessage("segunda");
        })(),
      }),
    );
    transport.responseFor = (command) => {
      if (command.type === "set_model") {
        liveModel = String(command.modelId);
        return defaultResponse(command);
      }
      if (command.type === "get_state") {
        return piResponse(command, {
          model: { provider: "openai", id: liveModel },
        });
      }
      if (command.type === "prompt") {
        transport.pushEvent({
          type: "agent_end",
          messages: [assistantMessage("ok", { model: liveModel })],
        });
      }
      return defaultResponse(command);
    };

    const events = await collectRuntimeEvents(session.handle!.events);
    const completed = events.filter((event) => event.type === "turn.complete");

    expect(transport.starts).toHaveLength(1);
    expect(transport.commands).toContainEqual(
      expect.objectContaining({ type: "set_model", provider: "openai", modelId: "gpt-4.1" }),
    );
    expect(completed).toHaveLength(2);
    expect(completed[0]).toMatchObject({ execution: { model: "gpt-5.5" } });
    expect(completed[1]).toMatchObject({ execution: { model: "gpt-4.1" } });
  });

  it("reapplies the requested model after resume when the session file still has the old model", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-pi-provider-model-resume-"));
    const sessionFile = join(cwd, "session.jsonl");
    writeFileSync(sessionFile, "{}");

    const transport = new FakePiRpcTransport();
    let liveModel = "gpt-5.5";
    transport.responseFor = (command) => {
      if (command.type === "set_model") {
        liveModel = String(command.modelId);
        return defaultResponse(command);
      }
      if (command.type === "get_state") {
        return piResponse(command, {
          sessionFile,
          model: { provider: "openai", id: liveModel },
        });
      }
      if (command.type === "prompt") {
        transport.pushEvent({
          type: "agent_end",
          messages: [assistantMessage("ok", { model: liveModel })],
        });
      }
      return defaultResponse(command);
    };

    const events = await collectRuntimeEvents(
      createPiRuntimeProvider({ transport }).startSession(
        createStartRequest("continua", {
          cwd,
          model: "openai/gpt-4.1",
          resumeSession: {
            displayId: "session",
            params: {
              sessionFile,
              cwd,
            },
          },
        }),
      ).events,
    );

    const commandTypes = transport.commands.map((command) => command.type);
    expect(commandTypes.slice(0, 4)).toEqual(["switch_session", "get_state", "set_model", "get_state"]);
    expect(transport.commands).toContainEqual(
      expect.objectContaining({ type: "set_model", provider: "openai", modelId: "gpt-4.1" }),
    );
    expect(commandTypes.indexOf("set_model")).toBeLessThan(commandTypes.indexOf("prompt"));
    expect(events.find((event) => event.type === "turn.complete")).toMatchObject({
      execution: { model: "gpt-4.1" },
    });
  });

  it("throws when live set_model RPC fails instead of reporting success", async () => {
    const transport = new FakePiRpcTransport();
    const session: { handle?: RuntimeSessionHandle } = {};
    session.handle = createPiRuntimeProvider({ transport }).startSession(
      createStartRequest("primeira", {
        prompt: (async function* () {
          yield promptMessage("primeira");
          await expect(session.handle?.setModel?.("openai/gpt-4.1")).rejects.toThrow(/unknown model|set_model/);
          yield promptMessage("segunda");
        })(),
      }),
    );
    transport.responseFor = (command) => {
      if (command.type === "set_model") {
        return {
          id: command.id,
          type: "response",
          command: "set_model",
          success: false,
          error: "unknown model",
        };
      }
      if (command.type === "prompt") {
        transport.pushEvent({
          type: "agent_end",
          messages: [assistantMessage("ok")],
        });
      }
      return defaultResponse(command);
    };

    const events = await collectRuntimeEvents(session.handle!.events);
    expect(events.filter((event) => event.type === "turn.complete")).toHaveLength(2);
    expect(transport.commands.filter((command) => command.type === "set_model")).toHaveLength(1);
  });

  it("throws when set_model succeeds but get_state still reports the previous model", async () => {
    const transport = new FakePiRpcTransport();
    const session: { handle?: RuntimeSessionHandle } = {};
    session.handle = createPiRuntimeProvider({ transport }).startSession(
      createStartRequest("primeira", {
        prompt: (async function* () {
          yield promptMessage("primeira");
          await expect(session.handle?.setModel?.("openai/gpt-4.1")).rejects.toThrow(/did not apply/);
          yield promptMessage("segunda");
        })(),
      }),
    );
    transport.responseFor = (command) => {
      if (command.type === "get_state") {
        return piResponse(command, {
          model: { provider: "openai", id: "gpt-5.5" },
        });
      }
      if (command.type === "prompt") {
        transport.pushEvent({
          type: "agent_end",
          messages: [assistantMessage("ok")],
        });
      }
      return defaultResponse(command);
    };

    const events = await collectRuntimeEvents(session.handle!.events);
    expect(events.filter((event) => event.type === "turn.complete")).toHaveLength(2);
    expect(transport.commands).toContainEqual(
      expect.objectContaining({ type: "set_model", provider: "openai", modelId: "gpt-4.1" }),
    );
  });

  it("flushes pre-start steering through Pi before the first prompt instead of host prompt concatenation", async () => {
    const transport = new FakePiRpcTransport();
    transport.pushEvent({ type: "agent_end", messages: [assistantMessage("fim")] });
    const handle = createPiRuntimeProvider({ transport }).startSession(createStartRequest("primeira"));

    await expect(
      handle.control?.({
        operation: "turn.steer",
        text: "segunda",
      }),
    ).resolves.toMatchObject({
      ok: true,
      data: {
        response: {
          data: {
            queued: true,
          },
        },
      },
    });

    await collectRuntimeEvents(handle.events);

    expect(transport.commands.map((command) => command.type)).toEqual([
      "get_state",
      "set_steering_mode",
      "steer",
      "get_session_stats",
      "prompt",
      "get_state",
    ]);
    expect(transport.commands).toContainEqual(expect.objectContaining({ type: "steer", message: "segunda" }));
    expect(transport.commands).toContainEqual(expect.objectContaining({ type: "prompt", message: "primeira" }));
  });

  it("routes active turn steering to Pi RPC", async () => {
    const transport = new FakePiRpcTransport();
    let releasePrompt: (() => void) | undefined;
    const promptStarted = new Promise<void>((resolve) => {
      transport.responseFor = (command) => {
        if (command.type !== "prompt") {
          return defaultResponse(command);
        }
        resolve();
        return new Promise<PiRpcResponse>((finish) => {
          releasePrompt = () => finish(defaultResponse(command));
        });
      };
    });

    const handle = createPiRuntimeProvider({ transport }).startSession(createStartRequest("controle ativo"));
    const eventsPromise = collectRuntimeEvents(handle.events);

    await promptStarted;
    await expect(
      handle.control?.({
        operation: "turn.steer",
        text: "muda o plano",
      }),
    ).resolves.toMatchObject({
      ok: true,
      state: {
        activeTurn: true,
      },
    });

    releasePrompt?.();
    transport.pushEvent({ type: "agent_end", messages: [assistantMessage("fim")] });

    await expect(eventsPromise).resolves.toContainEqual(expect.objectContaining({ type: "turn.complete" }));
    expect(transport.commands).toContainEqual(expect.objectContaining({ type: "set_steering_mode", mode: "all" }));
    expect(transport.commands).toContainEqual(expect.objectContaining({ type: "steer", message: "muda o plano" }));
  });

  it("does not reconfigure steering mode when Pi already drains steering messages together", async () => {
    const transport = new FakePiRpcTransport();
    transport.responseFor = (command) => {
      if (command.type === "get_state") {
        return piResponse(command, { steeringMode: "all" });
      }
      return defaultResponse(command);
    };
    transport.pushEvent({ type: "agent_end", messages: [] });

    await collectRuntimeEvents(
      createPiRuntimeProvider({ transport }).startSession(createStartRequest("sem reconfigurar")).events,
    );

    expect(transport.commands).not.toContainEqual(expect.objectContaining({ type: "set_steering_mode" }));
  });

  it("maps Pi queue updates to canonical queued/thinking status", async () => {
    const transport = new FakePiRpcTransport();
    transport.pushEvent({ type: "agent_start" });
    transport.pushEvent({ type: "queue_update", steering: ["muda o plano"], followUp: [] });
    transport.pushEvent({ type: "queue_update", steering: [], followUp: [] });
    transport.pushEvent({ type: "agent_end", messages: [assistantMessage("fim")] });

    const events = await collectRuntimeEvents(
      createPiRuntimeProvider({ transport }).startSession(createStartRequest("controle fila")).events,
    );

    expect(events).toContainEqual(expect.objectContaining({ type: "status", status: "queued" }));
    expect(events).toContainEqual(expect.objectContaining({ type: "status", status: "thinking" }));
  });

  it("sends channel prompts as regular Pi prompts", async () => {
    const transport = new FakePiRpcTransport();
    transport.pushEvent({ type: "agent_end", messages: [] });

    await collectRuntimeEvents(
      createPiRuntimeProvider({ transport }).startSession(createStartRequest("segunda")).events,
    );

    const promptCommand = transport.commands.find((command) => command.type === "prompt");
    expect(promptCommand).toMatchObject({
      type: "prompt",
      message: "segunda",
    });
    expect(promptCommand).not.toHaveProperty("streamingBehavior");
  });

  it("retries a prompt rejected with 'already processing' until pi settles", async () => {
    const transport = new FakePiRpcTransport();
    let promptAttempts = 0;
    transport.responseFor = (command) => {
      if (command.type !== "prompt") return undefined;
      promptAttempts += 1;
      if (promptAttempts < 3) {
        return {
          id: command.id,
          type: "response",
          command: "prompt",
          success: false,
          error: "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
        };
      }
      return defaultResponse(command);
    };
    transport.pushEvent({ type: "agent_end", messages: [assistantMessage("ok")] });

    const events = await collectRuntimeEvents(
      createPiRuntimeProvider({ transport }).startSession(createStartRequest("retry")).events,
    );

    expect(promptAttempts).toBeGreaterThanOrEqual(3);
    expect(events.map((event) => event.type)).not.toContain("turn.failed");
    expect(events.at(-1)).toMatchObject({ type: "turn.complete" });
    const promptCommands = transport.commands.filter((command) => command.type === "prompt");
    expect(promptCommands.length).toBeGreaterThanOrEqual(3);
    expect(promptCommands[0]).not.toHaveProperty("streamingBehavior");
  });

  // The provider waits 100 + 250 + 500 + 1000 + 2000 ms between the six prompts, so this test cannot finish in under
  // 3.85 s. On CI runners it measured 3.85-3.86 s against Bun's 5 s default; it says how long it may take.
  it("surfaces turn.failed after exhausting busy retries", async () => {
    const transport = new FakePiRpcTransport();
    transport.responseFor = (command) => {
      if (command.type !== "prompt") return undefined;
      return {
        id: command.id,
        type: "response",
        command: "prompt",
        success: false,
        error: "Agent is already processing. Specify streamingBehavior to queue.",
      };
    };

    const events = await collectRuntimeEvents(
      createPiRuntimeProvider({ transport }).startSession(createStartRequest("busy")).events,
    );

    const promptCount = transport.commands.filter((command) => command.type === "prompt").length;
    expect(promptCount).toBe(6); // initial + 5 backoff retries
    expect(events.at(-1)).toMatchObject({
      type: "turn.failed",
      failureKind: "transport",
      recoverable: true,
    });
  }, 20_000);

  it("does not treat leftover agent_end after interrupt as the next turn's complete", async () => {
    const transport = new FakePiRpcTransport();
    transport.pushEvent({
      type: "turn_end",
      message: assistantMessage("", { stopReason: "aborted", errorMessage: "aborted by user" }),
      toolResults: [],
    });
    transport.pushEvent({
      type: "agent_end",
      messages: [],
    });
    transport.responseFor = (command) => {
      if (command.type === "prompt" && command.message === "depois") {
        transport.pushEvent({ type: "agent_start" });
        transport.pushEvent({
          type: "agent_end",
          messages: [assistantMessage("segundo turno")],
        });
      }
      return defaultResponse(command);
    };

    const events = await collectRuntimeEvents(
      createPiRuntimeProvider({ transport }).startSession(
        createStartRequest("aborta", { prompt: twoPrompts("aborta", "depois") }),
      ).events,
    );

    const terminals = events.filter(
      (event) => event.type === "turn.complete" || event.type === "turn.failed" || event.type === "turn.interrupted",
    );
    expect(terminals.map((event) => event.type)).toEqual(["turn.interrupted", "turn.complete"]);
    expect(terminals[1]).toMatchObject({
      type: "turn.complete",
      usage: {
        outputTokens: 4,
      },
    });
    expect(transport.commands.filter((command) => command.type === "prompt")).toEqual([
      expect.objectContaining({ type: "prompt", message: "aborta" }),
      expect.objectContaining({ type: "prompt", message: "depois" }),
    ]);
  });

  it("recovers a stuck Pi runtime after interrupt so the next prompt is accepted", async () => {
    const stuckTransport = new FakePiRpcTransport();
    let aborted = false;
    stuckTransport.responseFor = (command) => {
      if (command.type === "abort") {
        aborted = true;
      }
      if (command.type === "get_state") {
        return piResponse(command, {
          isStreaming: aborted,
          isProcessing: aborted,
          sessionFile: "/tmp/pi-session.jsonl",
        });
      }
      return defaultResponse(command);
    };
    stuckTransport.pushEvent({
      type: "turn_end",
      message: assistantMessage("", { stopReason: "aborted", errorMessage: "aborted by user" }),
    });

    const liveTransport = new FakePiRpcTransport();
    liveTransport.responseFor = (command) => {
      if (command.type === "prompt") {
        liveTransport.pushEvent({ type: "agent_start" });
        liveTransport.pushEvent({
          type: "agent_end",
          messages: [assistantMessage("recuperado")],
        });
      }
      return defaultResponse(command);
    };

    const transports = [stuckTransport, liveTransport];
    const events = await collectRuntimeEvents(
      createPiRuntimeProvider({
        transportFactory: () => transports.shift() ?? liveTransport,
      }).startSession(createStartRequest("aborta", { prompt: twoPrompts("aborta", "depois") })).events,
    );

    expect(events.filter((event) => event.type === "turn.interrupted")).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({
      type: "turn.complete",
      usage: {
        outputTokens: 4,
      },
    });
    expect(stuckTransport.closed).toBe(true);
    expect(liveTransport.starts).toHaveLength(1);
    expect(liveTransport.commands).toContainEqual(expect.objectContaining({ type: "prompt", message: "depois" }));
    expect(stuckTransport.commands.filter((command) => command.type === "abort").length).toBeGreaterThan(0);
  });

  it("restarts a Pi transport that stays busy after interrupt instead of looping fake-completes", async () => {
    const stuckTransport = new FakePiRpcTransport();
    stuckTransport.responseFor = (command) => {
      if (command.type === "get_state") {
        return piResponse(command, { isStreaming: true, isProcessing: true });
      }
      if (command.type === "prompt") {
        if (command.message === "depois") {
          return {
            id: command.id,
            type: "response",
            command: "prompt",
            success: false,
            error:
              "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
          };
        }
        return defaultResponse(command);
      }
      return defaultResponse(command);
    };
    stuckTransport.pushEvent({
      type: "turn_end",
      message: assistantMessage("", { stopReason: "aborted", errorMessage: "aborted by user" }),
    });

    const liveTransport = new FakePiRpcTransport();
    liveTransport.responseFor = (command) => {
      if (command.type === "prompt") {
        liveTransport.pushEvent({ type: "agent_start" });
        liveTransport.pushEvent({
          type: "agent_end",
          messages: [assistantMessage("respawned")],
        });
      }
      return defaultResponse(command);
    };

    const transports = [stuckTransport, liveTransport];
    const events = await collectRuntimeEvents(
      createPiRuntimeProvider({
        transportFactory: () => transports.shift() ?? liveTransport,
      }).startSession(createStartRequest("aborta", { prompt: twoPrompts("aborta", "depois") })).events,
    );

    expect(events.filter((event) => event.type === "turn.complete")).toHaveLength(1);
    expect(events.filter((event) => event.type === "turn.failed")).toHaveLength(0);
    expect(events.at(-1)).toMatchObject({ type: "turn.complete" });
    expect(stuckTransport.closed).toBe(true);
    expect(liveTransport.starts.length).toBeGreaterThanOrEqual(1);
  });

  it("restarts a dead Pi RPC transport before sending a prompt", async () => {
    const deadTransport = new FakePiRpcTransport();
    deadTransport.responseFor = (command) => {
      if (command.type === "prompt") {
        throw new Error("Pi RPC transport is not connected");
      }
      return defaultResponse(command);
    };

    const liveTransport = new FakePiRpcTransport();
    liveTransport.pushEvent({
      type: "agent_end",
      messages: [assistantMessage("recuperado")],
    });

    const transports = [deadTransport, liveTransport];
    const events = await collectRuntimeEvents(
      createPiRuntimeProvider({
        transportFactory: () => transports.shift() ?? liveTransport,
      }).startSession(createStartRequest("continua")).events,
    );

    expect(events.map((event) => event.type)).not.toContain("turn.failed");
    expect(events.at(-1)).toMatchObject({ type: "turn.complete" });
    expect(deadTransport.closed).toBe(true);
    expect(liveTransport.starts).toHaveLength(1);
    expect(liveTransport.commands).toContainEqual(
      expect.objectContaining({
        type: "prompt",
        message: "continua",
      }),
    );
    expect(liveTransport.commands.find((command) => command.type === "prompt")).not.toHaveProperty("streamingBehavior");
  });

  it("warns around 85% context fill and still sends the prompt", async () => {
    const transport = new FakePiRpcTransport();
    transport.responseFor = (command) => {
      if (command.type === "get_session_stats") {
        return piResponse(command, {
          contextUsage: { tokens: 870_000, contextWindow: 1_000_000, percent: 87 },
        });
      }
      if (command.type === "prompt") {
        transport.pushEvent({ type: "agent_end", messages: [assistantMessage("ok")] });
      }
      return defaultResponse(command);
    };

    const events = await collectRuntimeEvents(
      createPiRuntimeProvider({ transport }).startSession(createStartRequest("continua")).events,
    );

    const notice = events.find((event) => event.type === "status" && event.rawEvent?.type === "context.saturation");
    expect(notice).toMatchObject({
      rawEvent: {
        level: "warn",
        usedTokens: 870_000,
        limitTokens: 1_000_000,
      },
    });
    expect(String((notice as { rawEvent?: { message?: string } }).rawEvent?.message)).toContain("87%");
    expect(String((notice as { rawEvent?: { message?: string } }).rawEvent?.message)).not.toMatch(
      /Timeout waiting for Pi RPC/,
    );
    expect(transport.commands.some((command) => command.type === "compact")).toBe(false);
    expect(transport.commands).toContainEqual(expect.objectContaining({ type: "prompt", message: "continua" }));
    expect(events.at(-1)?.type).toBe("turn.complete");
    const session = events.find((event) => event.type === "turn.complete");
    expect(session && session.type === "turn.complete" ? session.session?.params?.contextWindow : undefined).toBe(
      1_000_000,
    );
  });

  it("compacts on its own budget before a saturated prompt and does not start the prompt when compaction stalls", async () => {
    const transport = new FakePiRpcTransport();
    transport.responseFor = (command) => {
      if (command.type === "get_session_stats") {
        return piResponse(command, {
          contextUsage: { tokens: 993_099, contextWindow: 1_000_000, percent: 99.3 },
        });
      }
      if (command.type === "compact") {
        throw new Error("Timeout waiting for Pi RPC response to compact");
      }
      if (command.type === "prompt") {
        transport.pushEvent({ type: "agent_end", messages: [assistantMessage("should-not-run")] });
      }
      return defaultResponse(command);
    };

    const events = await collectRuntimeEvents(
      createPiRuntimeProvider({ transport }).startSession(createStartRequest("continua")).events,
    );

    const failed = events.find((event) => event.type === "turn.failed");
    expect(failed).toMatchObject({ type: "turn.failed", recoverable: true });
    if (failed?.type === "turn.failed") {
      expect(failed.error).toContain("993,099");
      expect(failed.error).toContain("compaction stalled");
      expect(failed.error).not.toMatch(/Timeout waiting for Pi RPC/);
      expect(
        classifyRuntimeContextWindowFailure({
          runtimeProvider: "pi",
          error: failed.error,
          rawEvent: failed.rawEvent,
        }),
      ).toBeNull();
    }
    expect(transport.commands.some((command) => command.type === "compact")).toBe(true);
    expect(transport.commands.some((command) => command.type === "prompt")).toBe(false);
  });

  it("sends the prompt after dedicated compaction brings the session back under the critical line", async () => {
    const transport = new FakePiRpcTransport();
    let statsCalls = 0;
    transport.responseFor = (command) => {
      if (command.type === "get_session_stats") {
        statsCalls += 1;
        const tokens = statsCalls === 1 ? 993_099 : 40_000;
        return piResponse(command, {
          contextUsage: { tokens, contextWindow: 1_000_000, percent: tokens / 10_000 },
        });
      }
      if (command.type === "prompt") {
        transport.pushEvent({ type: "agent_end", messages: [assistantMessage("depois")] });
      }
      return defaultResponse(command);
    };

    const events = await collectRuntimeEvents(
      createPiRuntimeProvider({ transport }).startSession(createStartRequest("continua")).events,
    );

    const types = transport.commands.map((command) => command.type);
    expect(types.indexOf("compact")).toBeGreaterThan(-1);
    expect(types.indexOf("compact")).toBeLessThan(types.indexOf("prompt"));
    expect(events.some((event) => event.type === "turn.failed")).toBe(false);
    expect(events.at(-1)?.type).toBe("turn.complete");
  });

  it("refuses a still-saturated session after compaction instead of starting the prompt", async () => {
    const transport = new FakePiRpcTransport();
    transport.responseFor = (command) => {
      if (command.type === "get_session_stats") {
        return piResponse(command, {
          contextUsage: { tokens: 993_867, contextWindow: 1_000_000, percent: 99.4 },
        });
      }
      return defaultResponse(command);
    };

    const events = await collectRuntimeEvents(
      createPiRuntimeProvider({ transport }).startSession(createStartRequest("continua")).events,
    );

    const failed = events.find((event) => event.type === "turn.failed");
    expect(failed && failed.type === "turn.failed" ? failed.error : "").toMatch(/saturated at 99\.4%/);
    expect(failed && failed.type === "turn.failed" ? failed.error : "").not.toMatch(/Timeout waiting for Pi RPC/);
    expect(transport.commands.some((command) => command.type === "compact")).toBe(true);
    expect(transport.commands.some((command) => command.type === "prompt")).toBe(false);
  });

  it("keeps the short prompt RPC timeout and gives compact its own longer budget", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-pi-timeout-"));
    const scriptPath = join(dir, "pi-rpc-mock.mjs");
    writeFileSync(
      scriptPath,
      [
        "let buffer = '';",
        "const promptDelay = Number(process.env.PROMPT_DELAY_MS ?? 0);",
        "const compactDelay = Number(process.env.COMPACT_DELAY_MS ?? 0);",
        "process.stdin.on('data', (chunk) => {",
        "  buffer += chunk.toString();",
        "  let index;",
        "  while ((index = buffer.indexOf('\\n')) >= 0) {",
        "    const line = buffer.slice(0, index).replace(/\\r$/, '');",
        "    buffer = buffer.slice(index + 1);",
        "    if (!line.trim()) continue;",
        "    const command = JSON.parse(line);",
        "    const delayMs = command.type === 'compact' ? compactDelay : command.type === 'prompt' ? promptDelay : 0;",
        "    setTimeout(() => {",
        "      process.stdout.write(JSON.stringify({ id: command.id, type: 'response', command: command.type, success: true, data: {} }) + '\\n');",
        "    }, delayMs);",
        "  }",
        "});",
        "",
      ].join("\n"),
    );

    const promptTimeout = createPiRpcSubprocessTransport({
      command: process.execPath,
      commandArgs: [scriptPath],
      responseTimeoutMs: 80,
      compactTimeoutMs: 1_000,
    });
    const compactTimeout = createPiRpcSubprocessTransport({
      command: process.execPath,
      commandArgs: [scriptPath],
      responseTimeoutMs: 30_000,
      compactTimeoutMs: 80,
    });
    try {
      await promptTimeout.start({
        cwd: dir,
        env: { ...process.env, PROMPT_DELAY_MS: "300", COMPACT_DELAY_MS: "120" },
      });
      await expect(promptTimeout.send({ type: "prompt", message: "hi" })).rejects.toThrow(
        "Timeout waiting for Pi RPC response to prompt",
      );
      await expect(promptTimeout.send({ type: "compact" })).resolves.toMatchObject({
        success: true,
        command: "compact",
      });

      await compactTimeout.start({
        cwd: dir,
        env: { ...process.env, COMPACT_DELAY_MS: "300" },
      });
      try {
        await compactTimeout.send({ type: "compact" });
        throw new Error("compact should have exceeded its budget");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        expect(message).toContain("Context compaction stalled");
        expect(message).not.toMatch(/Timeout waiting for Pi RPC/);
      }
    } finally {
      await promptTimeout.close().catch(() => {});
      await compactTimeout.close().catch(() => {});
    }
  });
});

function createStartRequest(text: string, overrides: Partial<RuntimeStartRequest> = {}): RuntimeStartRequest {
  return {
    prompt: onePrompt(text),
    model: "openai/gpt-5.5",
    effort: "high",
    cwd: "/tmp",
    abortController: new AbortController(),
    systemPromptAppend: "Ravi runtime instructions",
    ...overrides,
  };
}

function modelBrokerBinding(): NonNullable<RuntimeStartRequest["modelBroker"]> {
  return {
    version: 1,
    brokerId: "hub",
    leaseId: "grant_pi_test",
    attemptId: "attempt_pi_test",
    turnId: "turn_pi_test",
    runtimeId: "runtime_test",
    runtimeProvider: "pi",
    model: "openai/gpt-5.5",
    routeRevision: "route_test",
    compatibilityRevision: "compat_test",
    expiresAt: Date.now() + 60_000,
    transport: {
      scheme: "local-http-forwarder-v1",
      protocol: "openai-completions",
      origin: "http://127.0.0.1:43123",
      path: "/v1/chat/completions",
      publicHeaders: { "x-public-route": "binding_test" },
    },
    profileRef: "profile_test",
    selectionCompatibilityKey: "selection_test",
    principalIsolation: "cgroup",
  };
}

function promptMessage(text: string): RuntimePromptMessage {
  return {
    type: "user",
    message: {
      role: "user",
      content: text,
    },
    session_id: "session",
    parent_tool_use_id: null,
  };
}

async function* onePrompt(text: string): AsyncGenerator<RuntimePromptMessage> {
  yield promptMessage(text);
}

async function* twoPrompts(first: string, second: string): AsyncGenerator<RuntimePromptMessage> {
  yield promptMessage(first);
  yield promptMessage(second);
}

async function collectRuntimeEvents(events: AsyncIterable<RuntimeEvent>): Promise<RuntimeEvent[]> {
  const collected: RuntimeEvent[] = [];
  for await (const event of events) {
    collected.push(event);
  }
  return collected;
}

function assistantMessage(text: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-responses",
    provider: "openai",
    model: "gpt-5.5",
    responseId: "resp-1",
    usage: {
      input: 12,
      output: 4,
      cacheRead: 2,
      cacheWrite: 1,
      totalTokens: 19,
    },
    stopReason: "stop",
    timestamp: Date.now(),
    ...overrides,
  };
}

function defaultResponse(command: PiRpcCommand): PiRpcResponse {
  return piResponse(command, {});
}

function piResponse(command: PiRpcCommand, data: unknown): PiRpcResponse {
  return {
    id: command.id,
    type: "response",
    command: command.type,
    success: true,
    data,
  };
}

function createTestQueue<T>(): TestQueue<T> {
  const values: T[] = [];
  const waiters: Array<{
    resolve: (result: IteratorResult<T>) => void;
    reject: (error: unknown) => void;
  }> = [];
  let ended = false;
  let failure: unknown;

  return {
    push(value) {
      if (ended || failure) {
        return;
      }
      const waiter = waiters.shift();
      if (waiter) {
        waiter.resolve({ value, done: false });
        return;
      }
      values.push(value);
    },
    end() {
      if (ended || failure) {
        return;
      }
      ended = true;
      while (waiters.length > 0) {
        waiters.shift()!.resolve({ value: undefined as T, done: true });
      }
    },
    fail(error) {
      if (ended || failure) {
        return;
      }
      failure = error;
      while (waiters.length > 0) {
        waiters.shift()!.reject(error);
      }
    },
    drain() {
      return values.splice(0, values.length);
    },
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (values.length > 0) {
            return Promise.resolve({ value: values.shift()!, done: false });
          }
          if (failure) {
            return Promise.reject(failure);
          }
          if (ended) {
            return Promise.resolve({ value: undefined as T, done: true });
          }
          return new Promise<IteratorResult<T>>((resolve, reject) => {
            waiters.push({ resolve, reject });
          });
        },
      };
    },
  };
}

describe("pi provider with a missing binary", () => {
  it("fails the turn with the typed provider-unavailable error and no uncaught exception", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-pi-missing-bin-"));
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => uncaught.push(error);
    process.on("uncaughtException", onUncaught);
    try {
      const provider = createPiRuntimeProvider({ command: join(dir, "no-such-pi-binary") });
      const events = await collectRuntimeEvents(provider.startSession(createStartRequest("hi", { cwd: dir })).events);
      const failed = events.filter((event) => event.type === "turn.failed");
      expect(failed).toHaveLength(1);
      const failure = failed[0] as unknown as {
        error: string;
        code?: string;
        suggestedAction?: string;
        recoverable?: boolean;
      };
      expect(failure.code).toBe("RUNTIME_PROVIDER_UNAVAILABLE");
      expect(failure.recoverable).toBe(false);
      expect(failure.suggestedAction).toContain("pi");
      expect(failure.error).not.toContain(dir);
      expect(failure.error).not.toContain("ENOENT");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(uncaught).toEqual([]);
    } finally {
      process.off("uncaughtException", onUncaught);
    }
  }, 20_000);

  it("keeps the session alive when the recovery respawn finds the binary gone and fails the next prompt typed", async () => {
    const transports: FakePiRpcTransport[] = [];
    const createTransport = () => {
      const transport = new FakePiRpcTransport();
      transports.push(transport);
      if (transports.length === 1) {
        transport.responseFor = (command) => {
          if (command.type === "prompt") return { ...piResponse(command, {}), success: false, error: "rejected" };
          if (command.type === "get_state") return piResponse(command, { isStreaming: true });
          return defaultResponse(command);
        };
      } else {
        transport.start = async () => {
          throw new RuntimeProviderUnavailableError({ provider: "pi", reason: "binary_not_found" });
        };
      }
      return transport;
    };

    const events = await collectRuntimeEvents(
      createPiRuntimeProvider({ transportFactory: createTransport }).startSession(
        createStartRequest("first", {
          prompt: (async function* () {
            yield promptMessage("first");
            yield promptMessage("second");
          })(),
        }),
      ).events,
    );

    const failed = events.filter((event) => event.type === "turn.failed") as unknown as { code?: string }[];
    expect(failed.map((event) => event.code)).toEqual([undefined, "RUNTIME_PROVIDER_UNAVAILABLE"]);
  }, 20_000);
});

describe("pi clean-context sessions", () => {
  it("passes --no-context-files only when the workspace instructions are skipped", () => {
    expect(buildPiRpcProcessArgs({ cwd: "/tmp", env: {}, disableContextFiles: true })).toContain("--no-context-files");
    expect(buildPiRpcProcessArgs({ cwd: "/tmp", env: {} })).not.toContain("--no-context-files");
  });
});

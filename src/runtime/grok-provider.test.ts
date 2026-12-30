import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  authorizeGrokAcpPermission,
  buildGrokAcpInitializeParams,
  buildGrokAcpProcessArgs,
  buildGrokAcpSpawnEnv,
  createGrokAcpSubprocessTransport,
  createGrokRuntimeProvider,
  extractGrokPermissionTool,
  isGrokAcpPromptCompletedOk,
  GROK_FAIL_CLOSED_TOOL_IDS,
  GROK_MCP_TOOL_IDS,
  isGrokMcpPermissionRequest,
  isGrokScopedPermissionRule,
  mapGrokToolNameToRavi,
  resolveGrokAcpClientVersion,
  resolveGrokToolAccessRules,
  selectGrokAuthMethod,
  selectGrokPermissionOutcome,
  toGrokEffort,
  type GrokAcpNotification,
  type GrokAcpStartInput,
  type GrokAcpTransport,
} from "./grok-provider.js";
import {
  PROVIDER_ENDED_AFTER_TOOLS_USER_MESSAGE,
  PROVIDER_ENDED_WITH_OPEN_TOOLS_USER_MESSAGE,
} from "./public-failure.js";
import { RUNTIME_POST_TOOL_CONTINUE_PROMPT } from "./turn-tool-continuation.js";
import type { RuntimeEvent, RuntimeHostServices, RuntimePromptMessage, RuntimeStartRequest } from "./types.js";

interface TestQueue<T> extends AsyncIterable<T> {
  push(value: T): void;
  end(): void;
  fail(error: unknown): void;
}

class FakeGrokAcpTransport implements GrokAcpTransport {
  readonly events: TestQueue<GrokAcpNotification> = createTestQueue<GrokAcpNotification>();
  readonly starts: GrokAcpStartInput[] = [];
  readonly requests: Array<{ method: string; params?: Record<string, unknown> }> = [];
  readonly notifications: Array<{ method: string; params?: Record<string, unknown> }> = [];
  responseFor?: (method: string, params?: Record<string, unknown>) => unknown | Promise<unknown>;
  closed = false;
  closeCalls = 0;

  async start(input: GrokAcpStartInput): Promise<void> {
    this.starts.push(input);
  }

  async request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    this.requests.push({ method, params });
    const response = await this.responseFor?.(method, params);
    if (response !== undefined) {
      return response;
    }
    return defaultGrokResponse(method);
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    this.notifications.push({ method, params });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.closeCalls += 1;
  }

  pushEvent(event: GrokAcpNotification): void {
    this.events.push(event);
  }

  endEvents(): void {
    this.events.end();
  }
}

describe("Grok Build runtime provider", () => {
  it("advertises an explicit subprocess RPC capability matrix", () => {
    expect(createGrokRuntimeProvider().getCapabilities()).toMatchObject({
      runtimeControl: {
        supported: true,
        operations: ["turn.interrupt"],
      },
      dynamicTools: {
        mode: "none",
      },
      execution: {
        mode: "subprocess-rpc",
      },
      sessionState: {
        mode: "provider-session-id",
        requiresCwdMatch: true,
      },
      usage: {
        semantics: "terminal-event",
      },
      tools: {
        permissionMode: "ravi-host",
        accessRequirement: "tool_and_executable",
        supportsParallelCalls: false,
      },
      systemPrompt: {
        mode: "append",
      },
      terminalEvents: {
        guarantee: "adapter",
      },
      skillVisibility: {
        availability: "none",
        loadedState: "none",
      },
      modelBroker: {
        protocols: ["openai-completions"],
        principalIsolation: "none",
      },
      supportsSessionResume: true,
      supportsSessionFork: false,
      supportsPartialText: true,
      supportsToolHooks: true,
      supportsHostSessionHooks: false,
      supportsPlugins: false,
      supportsMcpServers: false,
      supportsRemoteSpawn: false,
    });
  });

  it("never reintroduces daemon secrets into the subprocess spawn envelope", () => {
    const previous = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "daemon-secret-must-not-leak";
    try {
      const env = buildGrokAcpSpawnEnv({ env: { PATH: "/usr/bin", XAI_API_KEY: "from-request" } });
      expect(env.OPENAI_API_KEY).toBeUndefined();
      expect(env).toEqual({ PATH: "/usr/bin", XAI_API_KEY: "from-request" });
    } finally {
      if (previous === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = previous;
    }
  });

  it("spawns grok agent stdio under Ravi-hosted permission rules, not always-approve", () => {
    const args = buildGrokAcpProcessArgs({
      model: "grok-4",
      effort: "ultra",
      systemPromptAppend: "Ravi instructions",
      allowTools: ["Read"],
      denyTools: ["Bash", "Edit", "Grep", "WebFetch", "WebSearch", "MCPTool", "TodoWrite", "Agent", "Skill"],
    });
    expect(args).toEqual(
      expect.arrayContaining([
        "--no-auto-update",
        "--no-alt-screen",
        "--permission-mode",
        "default",
        "--deny",
        "Bash",
        "--deny",
        "Edit",
        "--tools",
        "read_file,list_dir",
        "--no-subagents",
        "-m",
        "grok-4",
        "--effort",
        "high",
        "--append-system-prompt",
        "Ravi instructions",
        "agent",
        "stdio",
      ]),
    );
    expect(args.join("\0")).not.toContain("--allow\0Read");
    expect(args.join("\0")).not.toContain("--allow\0Bash");
    expect(args).not.toContain("--always-approve");
    expect(args).not.toContain("bypassPermissions");
    expect(args.includes("Read") && args[args.indexOf("Read") - 1] === "--tools").toBe(false);
  });

  it("uses Grok internal tool IDs on --tools and never class-wide --allow for a Bash grant", () => {
    const args = buildGrokAcpProcessArgs({
      allowTools: ["Bash"],
      denyTools: ["Read", "Edit", "Grep", "WebFetch", "WebSearch", "MCPTool", "TodoWrite", "Agent", "Skill"],
    });
    expect(args).toEqual(expect.arrayContaining(["--tools", "run_terminal_cmd", "--deny", "Read", "--no-subagents"]));
    expect(args.join("\0")).not.toContain("--allow\0Bash");
    expect(args).not.toContain("--always-approve");
    const toolsValue = args[args.indexOf("--tools") + 1];
    expect(toolsValue).toBe("run_terminal_cmd");
    expect(toolsValue).not.toContain("Bash");
    expect(toolsValue).not.toContain("Read");
    expect(toolsValue).not.toContain("Edit");
  });

  it("fail-closes empty grants by stripping Agent/todo_write and passing --no-subagents", () => {
    const args = buildGrokAcpProcessArgs({
      allowTools: [],
      denyTools: [],
    });
    const disallowed = args[args.indexOf("--disallowed-tools") + 1];
    expect(args).toEqual(expect.arrayContaining(["--permission-mode", "default", "--no-subagents"]));
    expect(args).not.toContain("--tools");
    expect(disallowed).toContain("todo_write");
    expect(disallowed).toContain("Agent");
    expect(disallowed).toContain("task");
    expect(disallowed).toContain("run_terminal_cmd");
    expect(GROK_FAIL_CLOSED_TOOL_IDS).toEqual(expect.arrayContaining(["todo_write", "Agent", "task"]));
    expect(args).not.toContain("--always-approve");
  });

  it("emits scoped --allow rules only when they are real grants, never a bare class", () => {
    const args = buildGrokAcpProcessArgs({
      allowTools: ["Read"],
      denyTools: ["Bash"],
      allowRules: ["Read(src/**)", "Read", "Bash(git *)"],
    });
    expect(args).toEqual(expect.arrayContaining(["--allow", "Read(src/**)", "--allow", "Bash(git *)"]));
    expect(args.join("\0")).not.toContain("--allow\0Read\0");
    expect(args.join("\0")).not.toContain("--allow\0Bash\0");
  });

  it("maps strongest Ravi effort values onto Grok high", () => {
    expect(toGrokEffort("none")).toBe("none");
    expect(toGrokEffort("minimal")).toBe("minimal");
    expect(toGrokEffort("low")).toBe("low");
    expect(toGrokEffort("medium")).toBe("medium");
    expect(toGrokEffort("high")).toBe("high");
    expect(toGrokEffort("xhigh")).toBe("high");
    expect(toGrokEffort("max")).toBe("high");
    expect(toGrokEffort("ultra")).toBe("high");
  });

  it("prefers xai.api_key when the env key is present", () => {
    expect(selectGrokAuthMethod([{ id: "cached_token" }, { id: "xai.api_key" }], { XAI_API_KEY: "xai-test" })).toBe(
      "xai.api_key",
    );
    expect(selectGrokAuthMethod([{ id: "cached_token" }, { id: "xai.api_key" }], {})).toBe("cached_token");
  });

  it("selects allow or reject permission options from Ravi's decision, never by default", () => {
    const options = [
      { optionId: "reject-once", kind: "reject_once" },
      { optionId: "allow-once", kind: "allow_once" },
    ];
    expect(selectGrokPermissionOutcome(options, "allow")).toEqual({ outcome: "selected", optionId: "allow-once" });
    expect(selectGrokPermissionOutcome(options, "reject")).toEqual({ outcome: "selected", optionId: "reject-once" });
    expect(selectGrokPermissionOutcome(options)).toEqual({ outcome: "selected", optionId: "reject-once" });
  });

  it("selects only allow_once / reject_once and never allow_always or disallow", () => {
    expect(
      selectGrokPermissionOutcome(
        [
          { optionId: "disallow", kind: "disallow" },
          { optionId: "allow-always", kind: "allow_always" },
          { optionId: "allow-once", kind: "allow_once" },
        ],
        "allow",
      ),
    ).toEqual({ outcome: "selected", optionId: "allow-once" });
    expect(
      selectGrokPermissionOutcome(
        [
          { optionId: "allow-always", kind: "allow_always" },
          { optionId: "disallow", kind: "disallow" },
        ],
        "allow",
      ),
    ).toEqual({ outcome: "cancelled" });
    expect(
      selectGrokPermissionOutcome(
        [
          { optionId: "allow-always", kind: "allow_always" },
          { optionId: "reject-once", kind: "reject_once" },
        ],
        "reject",
      ),
    ).toEqual({ outcome: "selected", optionId: "reject-once" });
  });

  it("maps Grok ACP tool names onto Ravi/Claude tool identities", () => {
    expect(mapGrokToolNameToRavi("Read file")).toBe("Read");
    expect(mapGrokToolNameToRavi("read")).toBe("Read");
    expect(mapGrokToolNameToRavi("read_file")).toBe("Read");
    expect(mapGrokToolNameToRavi("list_dir")).toBe("Read");
    expect(mapGrokToolNameToRavi("bash")).toBe("Bash");
    expect(mapGrokToolNameToRavi("run_terminal_cmd")).toBe("Bash");
    expect(mapGrokToolNameToRavi("search_replace")).toBe("Edit");
    expect(mapGrokToolNameToRavi("Write")).toBe("Edit");
    expect(mapGrokToolNameToRavi("todo_write")).toBe("TodoWrite");
    expect(mapGrokToolNameToRavi("task")).toBe("Agent");
    expect(mapGrokToolNameToRavi("get_command_or_subagent_output")).toBe("Agent");
    expect(
      extractGrokPermissionTool({
        toolCall: { title: "Read file", kind: "read", rawInput: { path: "README.md" } },
      }),
    ).toEqual({
      toolName: "Read",
      input: { path: "README.md" },
    });
    expect(
      extractGrokPermissionTool({
        toolCall: { toolName: "run_terminal_cmd", rawInput: { command: "git status" } },
      }),
    ).toEqual({
      toolName: "Bash",
      input: { command: "git status" },
    });
  });

  it("fail-closes spawn rules when no Ravi tool hook is present", async () => {
    const rules = await resolveGrokToolAccessRules();
    expect(rules.allow).toEqual([]);
    expect(rules.deny).toEqual([
      "Bash",
      "Edit",
      "Read",
      "Grep",
      "WebFetch",
      "WebSearch",
      "MCPTool",
      "TodoWrite",
      "Agent",
      "Skill",
    ]);
    expect(rules.allowToolIds).toEqual([]);
    expect(rules.allowSubagents).toBe(false);
    expect(rules.denyToolIds).toEqual(expect.arrayContaining(["todo_write", "Agent", "task", "run_terminal_cmd"]));
  });

  it("materializes spawn allow/deny from Ravi canUseTool grants", async () => {
    const canUseTool = async (toolName: string) => ({
      behavior: toolName === "Read" || toolName === "Grep" ? ("allow" as const) : ("deny" as const),
      reason: `${toolName} permission denied.`,
    });
    const rules = await resolveGrokToolAccessRules(canUseTool);
    expect(rules.allow).toEqual(["Read", "Grep"]);
    expect(rules.deny).toEqual(["Bash", "Edit", "WebFetch", "WebSearch", "MCPTool", "TodoWrite", "Agent", "Skill"]);
    expect(rules.allowToolIds).toEqual(["read_file", "list_dir", "grep"]);
    expect(rules.allowSubagents).toBe(false);
  });

  it("fail-closes unknown Grok tools that are not in the hosted catalog", async () => {
    await expect(
      authorizeGrokAcpPermission(
        {
          options: [
            { optionId: "reject-once", kind: "reject_once" },
            { optionId: "allow-once", kind: "allow_once" },
          ],
          toolCall: { toolName: "mystery_auto_exec", rawInput: {} },
        },
        {
          canUseTool: async () => ({ behavior: "allow" }),
        },
      ),
    ).resolves.toEqual({ outcome: "selected", optionId: "reject-once" });
  });

  it("fail-closes ACP permission requests when Ravi hooks are missing", async () => {
    await expect(
      authorizeGrokAcpPermission({
        options: [
          { optionId: "reject-once", kind: "reject_once" },
          { optionId: "allow-once", kind: "allow_once" },
        ],
        toolCall: { kind: "read", rawInput: { path: "README.md" } },
      }),
    ).resolves.toEqual({ outcome: "selected", optionId: "reject-once" });
  });

  it("denies an ACP permission request when Ravi did not grant the tool", async () => {
    const outcome = await authorizeGrokAcpPermission(
      {
        options: [
          { optionId: "reject-once", kind: "reject_once" },
          { optionId: "allow-once", kind: "allow_once" },
        ],
        toolCall: { kind: "bash", rawInput: { command: "rm -rf /" } },
      },
      {
        canUseTool: async (toolName) => ({
          behavior: toolName === "Read" ? "allow" : "deny",
          reason: `${toolName} permission denied.`,
        }),
      },
    );
    expect(outcome).toEqual({ outcome: "selected", optionId: "reject-once" });
  });

  it("allows an ACP permission request only for tools Ravi granted", async () => {
    const outcome = await authorizeGrokAcpPermission(
      {
        options: [
          { optionId: "reject-once", kind: "reject_once" },
          { optionId: "allow-once", kind: "allow_once" },
        ],
        toolCall: { kind: "read", rawInput: { path: "README.md" } },
      },
      {
        canUseTool: async (toolName) => ({
          behavior: toolName === "Read" ? "allow" : "deny",
          reason: `${toolName} permission denied.`,
        }),
      },
    );
    expect(outcome).toEqual({ outcome: "selected", optionId: "allow-once" });
  });

  it("routes Grok shell permission requests through canUseTool(Bash) and command execution", async () => {
    const tools: string[] = [];
    const commands: string[] = [];
    const outcome = await authorizeGrokAcpPermission(
      {
        options: [
          { optionId: "reject-once", kind: "reject_once" },
          { optionId: "allow-once", kind: "allow_once" },
        ],
        toolCall: { toolName: "run_terminal_cmd", rawInput: { command: "git status" } },
      },
      {
        canUseTool: async (toolName) => {
          tools.push(toolName);
          return { behavior: toolName === "Bash" ? "allow" : "deny" };
        },
        approveRuntimeRequest: async (request) => {
          if (request.kind === "command_execution" && typeof request.input?.command === "string") {
            commands.push(request.input.command);
            return { approved: request.input.command.startsWith("git ") };
          }
          return { approved: false, reason: "unexpected" };
        },
      },
    );
    expect(tools).toContain("Bash");
    expect(commands).toEqual(["git status"]);
    expect(outcome).toEqual({ outcome: "selected", optionId: "allow-once" });
  });

  it("denies a shell call when canUseTool(Bash) is missing even if the command would be approved", async () => {
    const outcome = await authorizeGrokAcpPermission(
      {
        options: [
          { optionId: "reject-once", kind: "reject_once" },
          { optionId: "allow-once", kind: "allow_once" },
        ],
        toolCall: { toolName: "run_terminal_cmd", rawInput: { command: "git status" } },
      },
      {
        canUseTool: async () => ({ behavior: "deny", reason: "Bash denied." }),
        approveRuntimeRequest: async () => ({ approved: true }),
      },
    );
    expect(outcome).toEqual({ outcome: "selected", optionId: "reject-once" });
  });

  it("denies a shell call when a command is present but no executable authorizer exists", async () => {
    const outcome = await authorizeGrokAcpPermission(
      {
        options: [
          { optionId: "reject-once", kind: "reject_once" },
          { optionId: "allow-once", kind: "allow_once" },
        ],
        toolCall: { toolName: "run_terminal_cmd", rawInput: { command: "git status" } },
      },
      {
        canUseTool: async () => ({ behavior: "allow" }),
      },
    );
    expect(outcome).toEqual({ outcome: "selected", optionId: "reject-once" });
  });

  it("wires prepareSession approvals through Ravi host services", async () => {
    const authorized: string[] = [];
    const hostServices: RuntimeHostServices = {
      authorizeCapability: async () => ({ allowed: true, inherited: false }),
      authorizeCommandExecution: async (request) => {
        authorized.push(`command:${request.command}`);
        return { approved: request.command === "git status" };
      },
      authorizeToolUse: async (request) => {
        authorized.push(`tool:${request.toolName}`);
        return { approved: request.toolName === "Read" };
      },
      requestUserInput: async () => ({ approved: true, answers: {} }),
      listDynamicTools: () => [],
      listNativeDynamicTools: () => [],
      executeDynamicTool: async () => ({ success: true, contentItems: [] }),
    };
    const prepared = await createGrokRuntimeProvider().prepareSession?.({
      agentId: "grok-probe",
      cwd: "/tmp",
      hostServices,
    });
    const approve = prepared?.startRequest?.approveRuntimeRequest;
    expect(approve).toBeTypeOf("function");
    await expect(
      approve!({
        kind: "permission",
        toolName: "Read",
        input: { path: "README.md" },
      }),
    ).resolves.toEqual({ approved: true });
    await expect(
      approve!({
        kind: "command_execution",
        toolName: "Bash",
        input: { command: "rm -rf /" },
      }),
    ).resolves.toEqual({ approved: false });
    expect(authorized).toEqual(["tool:Read", "command:rm -rf /"]);
  });

  it("starts a restricted Grok session with only granted tools enabled", async () => {
    const transport = new FakeGrokAcpTransport();
    const canUseTool = async (toolName: string) => ({
      behavior: toolName === "Read" ? ("allow" as const) : ("deny" as const),
      reason: `${toolName} permission denied.`,
    });

    await collectRuntimeEvents(
      createGrokRuntimeProvider({ transport }).startSession(createStartRequest("leia", { canUseTool })).events,
    );

    expect(transport.starts[0]).toMatchObject({
      allowTools: ["Read"],
      denyTools: ["Bash", "Edit", "Grep", "WebFetch", "WebSearch", "MCPTool", "TodoWrite", "Agent", "Skill"],
      allowSubagents: false,
    });
    const spawned = buildGrokAcpProcessArgs(transport.starts[0]);
    expect(spawned).toEqual(
      expect.arrayContaining(["--deny", "Bash", "--tools", "read_file,list_dir", "--no-subagents"]),
    );
    expect(spawned.join("\0")).not.toContain("--allow\0Read");
    expect(spawned.join("\0")).not.toContain("--allow\0Bash");
    expect(spawned).not.toContain("--always-approve");
    expect(spawned[spawned.indexOf("--tools") + 1]).not.toContain("Read");
    expect(spawned[spawned.indexOf("--disallowed-tools") + 1]).toEqual(expect.stringContaining("todo_write"));
  });

  it("includes a non-empty clientInfo.version on ACP initialize", async () => {
    const rejectedByGrok105 = {
      protocolVersion: 1,
      clientInfo: { name: "ravi", title: "Ravi Runtime" },
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
    };
    const params = buildGrokAcpInitializeParams();
    const version = resolveGrokAcpClientVersion();

    expect(version.length).toBeGreaterThan(0);
    expect(params).not.toEqual(rejectedByGrok105);
    expect(params).not.toHaveProperty("version");
    expect(params.protocolVersion).toBe(1);
    expect(params.clientInfo).toEqual({
      name: "ravi",
      title: "Ravi Runtime",
      version,
    });
    expect(params.clientInfo).not.toEqual({ name: "ravi", title: "Ravi Runtime" });
    expect(typeof params.clientInfo.version).toBe("string");
    expect(params.clientInfo.version.length).toBeGreaterThan(0);

    const transport = new FakeGrokAcpTransport();
    await collectRuntimeEvents(
      createGrokRuntimeProvider({ transport }).startSession(createStartRequest("init")).events,
    );

    expect(transport.requests.find((request) => request.method === "initialize")?.params).toEqual(params);
  });

  it("closes the Grok ACP transport idempotently", async () => {
    const transport = new FakeGrokAcpTransport();
    const handle = createGrokRuntimeProvider({ transport }).startSession(createStartRequest("close"));

    await handle.close?.();
    await handle.close?.();

    expect(transport.closeCalls).toBe(1);
  });

  it("normalizes a successful ACP prompt into canonical runtime events", async () => {
    const transport = new FakeGrokAcpTransport();
    transport.responseFor = (method) => {
      if (method === "session/prompt") {
        transport.pushEvent(
          sessionUpdate("agent_thought_chunk", {
            content: { type: "text", text: "hidden reasoning" },
          }),
        );
        transport.pushEvent(
          sessionUpdate("agent_message_chunk", {
            content: { type: "text", text: "ola" },
          }),
        );
        transport.pushEvent(
          sessionUpdate("agent_message_chunk", {
            content: { type: "text", text: " mundo" },
          }),
        );
        transport.pushEvent(
          sessionUpdate("usage_update", {
            used: 42,
            size: 200000,
          }),
        );
        return { stopReason: "end_turn" };
      }
      return defaultGrokResponse(method);
    };

    const events = await collectRuntimeEvents(
      createGrokRuntimeProvider({ transport }).startSession(createStartRequest("faz um teste")).events,
    );

    expect(events.map((event) => event.type)).toEqual([
      "thread.started",
      "turn.started",
      "provider.raw",
      "status",
      "provider.raw",
      "text.delta",
      "provider.raw",
      "text.delta",
      "provider.raw",
      "assistant.message",
      "turn.complete",
    ]);
    expect(events.find((event) => event.type === "assistant.message")).toMatchObject({
      type: "assistant.message",
      text: "ola mundo",
    });
    expect(events.filter((event) => event.type === "turn.complete")).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({
      type: "turn.complete",
      providerSessionId: "grok-session-1",
      session: {
        displayId: "grok-session-1",
        params: {
          integration: "acp",
          cwd: "/tmp",
          sessionId: "grok-session-1",
          model: "grok-4",
        },
      },
      execution: {
        provider: "grok",
        model: "grok-4",
        billingType: "unknown",
      },
      usage: {
        inputTokens: 42,
        outputTokens: 0,
      },
    });
    expect(transport.starts[0]).toMatchObject({
      cwd: "/tmp",
      model: "grok-4",
      effort: "high",
      allowTools: [],
      allowSubagents: false,
    });
    const emptyGrantArgs = buildGrokAcpProcessArgs(transport.starts[0]);
    expect(emptyGrantArgs).toEqual(expect.arrayContaining(["--no-subagents", "--disallowed-tools"]));
    expect(emptyGrantArgs[emptyGrantArgs.indexOf("--disallowed-tools") + 1]).toEqual(
      expect.stringContaining("todo_write"),
    );
    expect(transport.requests.map((request) => request.method)).toEqual([
      "initialize",
      "authenticate",
      "session/new",
      "session/prompt",
    ]);
    expect(transport.requests.find((request) => request.method === "session/prompt")?.params).toEqual({
      sessionId: "grok-session-1",
      prompt: [{ type: "text", text: "faz um teste" }],
    });
    expect(transport.closed).toBe(true);
  });

  it("maps tool_call updates into canonical tool events", async () => {
    const transport = new FakeGrokAcpTransport();
    transport.responseFor = (method) => {
      if (method === "session/prompt") {
        transport.pushEvent(
          sessionUpdate("tool_call", {
            toolCallId: "call_1",
            title: "Read file",
            kind: "read",
            rawInput: { path: "README.md" },
          }),
        );
        transport.pushEvent(
          sessionUpdate("tool_call_update", {
            toolCallId: "call_1",
            status: "completed",
            content: [{ type: "content", content: { type: "text", text: "ok" } }],
          }),
        );
        transport.pushEvent(
          sessionUpdate("agent_message_chunk", {
            content: { type: "text", text: "li o arquivo" },
          }),
        );
        return { stopReason: "end_turn" };
      }
      return defaultGrokResponse(method);
    };

    const events = await collectRuntimeEvents(
      createGrokRuntimeProvider({ transport }).startSession(createStartRequest("leia")).events,
    );

    expect(events.find((event) => event.type === "tool.started")).toMatchObject({
      type: "tool.started",
      toolUse: {
        id: "call_1",
        name: "Read",
        input: { path: "README.md" },
      },
    });
    expect(events.find((event) => event.type === "tool.completed")).toMatchObject({
      type: "tool.completed",
      toolUseId: "call_1",
      isError: false,
    });
    expect(events.filter((event) => event.type.startsWith("turn.")).map((event) => event.type)).toEqual([
      "turn.started",
      "turn.complete",
    ]);
  });

  it("does not empty-join distinct ACP agent messages into one assistant.message", async () => {
    const transport = new FakeGrokAcpTransport();
    transport.responseFor = (method) => {
      if (method === "session/prompt") {
        transport.pushEvent(
          sessionUpdate("agent_message_chunk", {
            content: { type: "text", text: "primeiro?" },
          }),
        );
        transport.pushEvent(
          sessionUpdate("agent_message_chunk", {
            content: { type: "text", text: "Olá" },
          }),
        );
        return { stopReason: "end_turn" };
      }
      return defaultGrokResponse(method);
    };

    const events = await collectRuntimeEvents(
      createGrokRuntimeProvider({ transport }).startSession(createStartRequest("oi")).events,
    );

    expect(
      events
        .filter(
          (event): event is Extract<RuntimeEvent, { type: "assistant.message" }> => event.type === "assistant.message",
        )
        .map((event) => event.text),
    ).toEqual(["primeiro?", "Olá"]);
    expect(
      events.some(
        (event) => event.type === "assistant.message" && "text" in event && event.text.includes("primeiro?Olá"),
      ),
    ).toBe(false);
    expect(events.findIndex((event) => event.type === "assistant.message")).toBeLessThan(
      events.findIndex((event) => event.type === "turn.complete"),
    );
  });

  it("emits each A1/A2/A3 ACP utterance as its own assistant.message before turn.complete", async () => {
    const transport = new FakeGrokAcpTransport();
    transport.responseFor = (method) => {
      if (method === "session/prompt") {
        transport.pushEvent(
          sessionUpdate("agent_message_chunk", {
            content: { type: "text", text: "A1_LIVESTR_X" },
          }),
        );
        transport.pushEvent(
          sessionUpdate("agent_message_chunk", {
            content: { type: "text", text: "A2_LIVESTR_X" },
          }),
        );
        transport.pushEvent(
          sessionUpdate("agent_message_chunk", {
            content: { type: "text", text: "A3_LIVESTR_X" },
          }),
        );
        return { stopReason: "end_turn" };
      }
      return defaultGrokResponse(method);
    };

    const events = await collectRuntimeEvents(
      createGrokRuntimeProvider({ transport }).startSession(createStartRequest("three")).events,
    );
    const assistantTexts = events
      .filter(
        (event): event is Extract<RuntimeEvent, { type: "assistant.message" }> => event.type === "assistant.message",
      )
      .map((event) => event.text);

    expect(assistantTexts).toEqual(["A1_LIVESTR_X", "A2_LIVESTR_X", "A3_LIVESTR_X"]);
    expect(assistantTexts.some((text) => text.includes("A1_LIVESTR_XA2_LIVESTR_X"))).toBe(false);
    const firstAssistant = events.findIndex((event) => event.type === "assistant.message");
    const lastAssistant = events.reduce(
      (last, event, index) => (event.type === "assistant.message" ? index : last),
      -1,
    );
    const turnComplete = events.findIndex((event) => event.type === "turn.complete");
    expect(firstAssistant).toBeGreaterThan(-1);
    expect(lastAssistant).toBeLessThan(turnComplete);
    expect(events[firstAssistant]).toMatchObject({ type: "assistant.message", text: "A1_LIVESTR_X" });
    expect(events.slice(firstAssistant + 1, lastAssistant).some((event) => event.type === "text.delta")).toBe(true);
  });

  it("flushes a completed Grok utterance on tool_call instead of empty-joining the next one", async () => {
    const transport = new FakeGrokAcpTransport();
    transport.responseFor = (method) => {
      if (method === "session/prompt") {
        transport.pushEvent(
          sessionUpdate("agent_message_chunk", {
            content: { type: "text", text: "A1_LIVESTR_X" },
          }),
        );
        transport.pushEvent(
          sessionUpdate("tool_call", {
            toolCallId: "call_a1",
            title: "Read file",
            kind: "read",
            rawInput: { path: "one.md" },
          }),
        );
        transport.pushEvent(
          sessionUpdate("tool_call_update", {
            toolCallId: "call_a1",
            status: "completed",
            content: [{ type: "content", content: { type: "text", text: "ok" } }],
          }),
        );
        transport.pushEvent(
          sessionUpdate("agent_message_chunk", {
            content: { type: "text", text: "A2_LIVESTR_X" },
          }),
        );
        transport.pushEvent(
          sessionUpdate("tool_call", {
            toolCallId: "call_a2",
            title: "Read file",
            kind: "read",
            rawInput: { path: "two.md" },
          }),
        );
        transport.pushEvent(
          sessionUpdate("tool_call_update", {
            toolCallId: "call_a2",
            status: "completed",
            content: [{ type: "content", content: { type: "text", text: "ok" } }],
          }),
        );
        transport.pushEvent(
          sessionUpdate("agent_message_chunk", {
            content: { type: "text", text: "A3_LIVESTR_X" },
          }),
        );
        return { stopReason: "end_turn" };
      }
      return defaultGrokResponse(method);
    };

    const events = await collectRuntimeEvents(
      createGrokRuntimeProvider({ transport }).startSession(createStartRequest("three tools")).events,
    );
    const types = events.map((event) => event.type);

    expect(
      events
        .filter(
          (event): event is Extract<RuntimeEvent, { type: "assistant.message" }> => event.type === "assistant.message",
        )
        .map((event) => event.text),
    ).toEqual(["A1_LIVESTR_X", "A2_LIVESTR_X", "A3_LIVESTR_X"]);
    expect(types.indexOf("assistant.message")).toBeLessThan(types.indexOf("tool.started"));
    expect(types.lastIndexOf("assistant.message")).toBeLessThan(types.lastIndexOf("turn.complete"));
    expect(
      events.some(
        (event) =>
          event.type === "assistant.message" && "text" in event && event.text.includes("A1_LIVESTR_XA2_LIVESTR_X"),
      ),
    ).toBe(false);
  });

  it("emits mid utterance, tool events, then a second utterance before turn.complete", async () => {
    const transport = new FakeGrokAcpTransport();
    transport.responseFor = (method) => {
      if (method === "session/prompt") {
        transport.pushEvent(
          sessionUpdate("agent_message_chunk", {
            content: { type: "text", text: "Vou listar os agentes deste Ravi." },
          }),
        );
        transport.pushEvent(
          sessionUpdate("tool_call", {
            toolCallId: "call_agents_list",
            title: "agents.list",
            kind: "mcp",
            rawInput: {},
          }),
        );
        transport.pushEvent(
          sessionUpdate("tool_call_update", {
            toolCallId: "call_agents_list",
            status: "completed",
            content: [{ type: "content", content: { type: "text", text: "main\njarvis" } }],
          }),
        );
        transport.pushEvent(
          sessionUpdate("agent_message_chunk", {
            content: { type: "text", text: "- main\n- jarvis" },
          }),
        );
        return { stopReason: "end_turn" };
      }
      return defaultGrokResponse(method);
    };

    const events = await collectRuntimeEvents(
      createGrokRuntimeProvider({ transport }).startSession(createStartRequest("lista os agentes")).events,
    );
    const assistantTexts = events
      .filter(
        (event): event is Extract<RuntimeEvent, { type: "assistant.message" }> => event.type === "assistant.message",
      )
      .map((event) => event.text);

    expect(assistantTexts).toEqual(["Vou listar os agentes deste Ravi.", "- main\n- jarvis"]);
    expect(events.filter((event) => event.type.startsWith("turn.")).map((event) => event.type)).toEqual([
      "turn.started",
      "turn.complete",
    ]);
    const firstAssistant = events.findIndex((event) => event.type === "assistant.message");
    const toolStarted = events.findIndex((event) => event.type === "tool.started");
    const toolCompleted = events.findIndex((event) => event.type === "tool.completed");
    const lastAssistant = events.reduce(
      (last, event, index) => (event.type === "assistant.message" ? index : last),
      -1,
    );
    const turnComplete = events.findIndex((event) => event.type === "turn.complete");
    expect(firstAssistant).toBeGreaterThan(-1);
    expect(firstAssistant).toBeLessThan(toolStarted);
    expect(toolStarted).toBeLessThan(toolCompleted);
    expect(toolCompleted).toBeLessThan(lastAssistant);
    expect(lastAssistant).toBeLessThan(turnComplete);
  });

  it("fails visibly when the ACP stream ends after a mid utterance and completed tool without a post-tool reply", async () => {
    const transport = new FakeGrokAcpTransport();
    transport.responseFor = (method) => {
      if (method === "session/prompt") {
        transport.pushEvent(
          sessionUpdate("agent_message_chunk", {
            content: { type: "text", text: "Vou listar os agentes deste Ravi." },
          }),
        );
        transport.pushEvent(
          sessionUpdate("tool_call", {
            toolCallId: "call_agents_list",
            title: "agents.list",
            kind: "mcp",
            rawInput: {},
          }),
        );
        transport.pushEvent(
          sessionUpdate("tool_call_update", {
            toolCallId: "call_agents_list",
            status: "completed",
            content: [{ type: "content", content: { type: "text", text: "ok" } }],
          }),
        );
        transport.endEvents();
        return new Promise(() => {});
      }
      return defaultGrokResponse(method);
    };

    const events = await collectRuntimeEvents(
      createGrokRuntimeProvider({ transport }).startSession(createStartRequest("lista os agentes")).events,
    );

    expect(
      events
        .filter(
          (event): event is Extract<RuntimeEvent, { type: "assistant.message" }> => event.type === "assistant.message",
        )
        .map((event) => event.text),
    ).toEqual(["Vou listar os agentes deste Ravi."]);
    expect(events.filter((event) => event.type.startsWith("turn.")).map((event) => event.type)).toEqual([
      "turn.started",
      "turn.failed",
    ]);
    expect(events.at(-1)).toMatchObject({
      type: "turn.failed",
      error: PROVIDER_ENDED_AFTER_TOOLS_USER_MESSAGE,
      recoverable: true,
    });
    expect(events.filter((event) => event.type === "turn.complete")).toHaveLength(0);
  });

  it("keeps token fragments of one Grok marker as a single assistant.message", async () => {
    const transport = new FakeGrokAcpTransport();
    transport.responseFor = (method) => {
      if (method === "session/prompt") {
        for (const text of ["A1", "_LIVE", "STR", "_X"]) {
          transport.pushEvent(
            sessionUpdate("agent_message_chunk", {
              content: { type: "text", text },
            }),
          );
        }
        return { stopReason: "end_turn" };
      }
      return defaultGrokResponse(method);
    };

    const events = await collectRuntimeEvents(
      createGrokRuntimeProvider({ transport }).startSession(createStartRequest("one marker")).events,
    );

    expect(
      events
        .filter(
          (event): event is Extract<RuntimeEvent, { type: "assistant.message" }> => event.type === "assistant.message",
        )
        .map((event) => event.text),
    ).toEqual(["A1_LIVESTR_X"]);
  });

  it("resumes an ACP session with session/load when stored state exists", async () => {
    const transport = new FakeGrokAcpTransport();
    transport.responseFor = (method) => {
      if (method === "session/prompt") {
        transport.pushEvent(
          sessionUpdate("agent_message_chunk", {
            content: { type: "text", text: "continuidade" },
          }),
        );
        return { stopReason: "end_turn" };
      }
      return defaultGrokResponse(method);
    };

    const events = await collectRuntimeEvents(
      createGrokRuntimeProvider({ transport }).startSession(
        createStartRequest("continua", {
          resume: "stored-session",
          resumeSession: {
            params: { sessionId: "stored-session", cwd: "/tmp" },
            displayId: "stored-session",
          },
        }),
      ).events,
    );

    expect(transport.requests.map((request) => request.method)).toEqual([
      "initialize",
      "authenticate",
      "session/load",
      "session/prompt",
    ]);
    expect(transport.requests.find((request) => request.method === "session/load")?.params).toEqual({
      sessionId: "stored-session",
      cwd: "/tmp",
      mcpServers: [],
    });
    expect(events.at(-1)).toMatchObject({
      type: "turn.complete",
      providerSessionId: "stored-session",
    });
  });

  it("respawns and reloads the session when a turn changes effort or the task env", async () => {
    const transports: FakeGrokAcpTransport[] = [];
    const env: Record<string, string> = { PATH: "/usr/bin" };
    const turn = (text: string, effort?: RuntimePromptMessage["runtimeOptions"]): RuntimePromptMessage => ({
      type: "user",
      message: { role: "user", content: text },
      session_id: "session",
      parent_tool_use_id: null,
      ...(effort ? { runtimeOptions: effort } : {}),
    });
    async function* prompts(): AsyncGenerator<RuntimePromptMessage> {
      yield turn("same effort", { effort: "high" });
      yield turn("task effort", { effort: "low" });
      env.RAVI_TASK_ID = "task-1";
      yield turn("task env", { effort: "low" });
      delete env.RAVI_TASK_ID;
      yield turn("back to default", { effort: "high" });
    }

    const events = await collectRuntimeEvents(
      createGrokRuntimeProvider({
        transportFactory: () => {
          const transport = new FakeGrokAcpTransport();
          transport.responseFor = (method) => {
            if (method === "session/load") {
              // History replay from the reloaded session must not leak into the next turn.
              transport.pushEvent(sessionUpdate("agent_message_chunk", { content: { type: "text", text: "old" } }));
            }
            return defaultGrokResponse(method);
          };
          transports.push(transport);
          return transport;
        },
      }).startSession(createStartRequest("unused", { prompt: prompts(), env })).events,
    );

    expect(transports.map((transport) => transport.starts[0]?.effort)).toEqual(["high", "low", "low", "high"]);
    expect(transports.map((transport) => transport.requests.map((request) => request.method))).toEqual([
      ["initialize", "authenticate", "session/new", "session/prompt"],
      ["initialize", "authenticate", "session/load", "session/prompt"],
      ["initialize", "authenticate", "session/load", "session/prompt"],
      ["initialize", "authenticate", "session/load", "session/prompt"],
    ]);
    expect(transports[1]?.requests.find((request) => request.method === "session/load")?.params).toMatchObject({
      sessionId: "grok-session-1",
    });
    expect(transports.slice(0, 3).every((transport) => transport.closed)).toBe(true);
    expect(events.filter((event) => event.type === "turn.complete")).toHaveLength(4);
    expect(JSON.stringify(events)).not.toContain('"old"');
  });

  it("respawns with the turn's model when a task changes it", async () => {
    const transports: FakeGrokAcpTransport[] = [];
    const turn = (text: string, model: string): RuntimePromptMessage => ({
      type: "user",
      message: { role: "user", content: text },
      session_id: "session",
      parent_tool_use_id: null,
      runtimeOptions: { model, effort: "high" },
    });

    await collectRuntimeEvents(
      createGrokRuntimeProvider({
        transportFactory: () => {
          const transport = new FakeGrokAcpTransport();
          transports.push(transport);
          return transport;
        },
      }).startSession(
        createStartRequest("unused", {
          prompt: (async function* () {
            yield turn("agent turn", "grok-4");
            yield turn("task turn", "grok-code-fast-1");
          })(),
        }),
      ).events,
    );

    expect(transports.map((transport) => transport.starts[0]?.model)).toEqual(["grok-4", "grok-code-fast-1"]);
  });

  it("does not prompt when the session is aborted during a respawn", async () => {
    const transports: FakeGrokAcpTransport[] = [];
    const abortController = new AbortController();
    async function* prompts(): AsyncGenerator<RuntimePromptMessage> {
      yield {
        type: "user",
        message: { role: "user", content: "task turn" },
        session_id: "session",
        parent_tool_use_id: null,
        runtimeOptions: { effort: "low" },
      };
    }

    await collectRuntimeEvents(
      createGrokRuntimeProvider({
        transportFactory: () => {
          const transport = new FakeGrokAcpTransport();
          if (transports.length > 0) {
            transport.responseFor = (method) => {
              if (method === "session/load") {
                abortController.abort();
              }
              return defaultGrokResponse(method);
            };
          }
          transports.push(transport);
          return transport;
        },
      }).startSession(createStartRequest("unused", { prompt: prompts(), abortController })).events,
    );

    expect(transports).toHaveLength(2);
    expect(transports[1]?.requests.map((request) => request.method)).not.toContain("session/prompt");
  });

  it("keeps the given transport when it cannot respawn", async () => {
    const transport = new FakeGrokAcpTransport();
    async function* prompts(): AsyncGenerator<RuntimePromptMessage> {
      yield {
        type: "user",
        message: { role: "user", content: "task effort" },
        session_id: "session",
        parent_tool_use_id: null,
        runtimeOptions: { effort: "low" },
      };
    }

    const events = await collectRuntimeEvents(
      createGrokRuntimeProvider({ transport }).startSession(createStartRequest("unused", { prompt: prompts() })).events,
    );

    expect(transport.starts).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: "turn.complete" });
  });

  it("emits a failed terminal event when Grok rejects a prompt", async () => {
    const transport = new FakeGrokAcpTransport();
    transport.responseFor = (method) => {
      if (method === "session/prompt") {
        return Promise.reject(new Error("Grok prompt was rejected"));
      }
      return defaultGrokResponse(method);
    };

    const events = await collectRuntimeEvents(
      createGrokRuntimeProvider({ transport }).startSession(createStartRequest("falha")).events,
    );

    expect(events.filter((event) => event.type.startsWith("turn.")).map((event) => event.type)).toEqual([
      "turn.started",
      "turn.failed",
    ]);
    expect(events.at(-1)).toMatchObject({
      type: "turn.failed",
      error: "Grok prompt was rejected",
      recoverable: true,
    });
  });

  it("continues ACP after cancelled tools-without-reply, then completes on the post-tool model step", async () => {
    const transport = new FakeGrokAcpTransport();
    let promptCount = 0;
    transport.responseFor = (method) => {
      if (method === "session/prompt") {
        promptCount += 1;
        if (promptCount === 1) {
          transport.pushEvent(
            sessionUpdate("tool_call", {
              toolCallId: "call_read",
              title: "Read file",
              kind: "read",
              rawInput: { path: "README.md" },
            }),
          );
          transport.pushEvent(
            sessionUpdate("tool_call_update", {
              toolCallId: "call_read",
              status: "completed",
              content: [{ type: "content", content: { type: "text", text: "ok" } }],
            }),
          );
          transport.pushEvent(
            sessionUpdate("tool_call", {
              toolCallId: "call_fetch",
              title: "WebFetch",
              kind: "fetch",
              rawInput: { url: "https://example.test/doc" },
            }),
          );
          transport.pushEvent(
            sessionUpdate("tool_call_update", {
              toolCallId: "call_fetch",
              status: "completed",
              content: [{ type: "content", content: { type: "text", text: "fetched" } }],
            }),
          );
          return { stopReason: "cancelled" };
        }
        transport.pushEvent(
          sessionUpdate("agent_message_chunk", {
            content: { type: "text", text: "li e busquei o documento." },
          }),
        );
        return { stopReason: "end_turn" };
      }
      return defaultGrokResponse(method);
    };

    const events = await collectRuntimeEvents(
      createGrokRuntimeProvider({ transport }).startSession(createStartRequest("leia e busque")).events,
    );

    expect(transport.requests.filter((request) => request.method === "session/prompt")).toHaveLength(2);
    expect(transport.requests.filter((request) => request.method === "session/prompt")[1]?.params).toEqual({
      sessionId: "grok-session-1",
      prompt: [{ type: "text", text: RUNTIME_POST_TOOL_CONTINUE_PROMPT }],
    });
    expect(events.filter((event) => event.type === "tool.completed")).toHaveLength(2);
    expect(
      events
        .filter(
          (event): event is Extract<RuntimeEvent, { type: "assistant.message" }> => event.type === "assistant.message",
        )
        .map((event) => event.text),
    ).toEqual(["li e busquei o documento."]);
    expect(events.filter((event) => event.type.startsWith("turn.")).map((event) => event.type)).toEqual([
      "turn.started",
      "turn.complete",
    ]);
    expect(events.filter((event) => event.type === "turn.interrupted")).toHaveLength(0);
  });

  it("fails visibly when the ACP stream ends after completed tools with no post-tool reply", async () => {
    const transport = new FakeGrokAcpTransport();
    transport.responseFor = (method) => {
      if (method === "session/prompt") {
        transport.pushEvent(
          sessionUpdate("tool_call", {
            toolCallId: "call_read",
            title: "Read file",
            kind: "read",
            rawInput: { path: "README.md" },
          }),
        );
        transport.pushEvent(
          sessionUpdate("tool_call_update", {
            toolCallId: "call_read",
            status: "completed",
            content: [{ type: "content", content: { type: "text", text: "ok" } }],
          }),
        );
        transport.endEvents();
        return new Promise(() => {});
      }
      return defaultGrokResponse(method);
    };

    const events = await collectRuntimeEvents(
      createGrokRuntimeProvider({ transport }).startSession(createStartRequest("leia")).events,
    );

    expect(events.filter((event) => event.type === "tool.completed")).toHaveLength(1);
    expect(events.filter((event) => event.type.startsWith("turn.")).map((event) => event.type)).toEqual([
      "turn.started",
      "turn.failed",
    ]);
    expect(events.at(-1)).toMatchObject({
      type: "turn.failed",
      error: PROVIDER_ENDED_AFTER_TOOLS_USER_MESSAGE,
      recoverable: true,
    });
  });

  it("continues after handle_prompt.done ok=true instead of interrupting or silently completing", async () => {
    expect(isGrokAcpPromptCompletedOk({ ok: true, stopReason: "cancelled" }, "cancelled")).toBe(true);
    expect(isGrokAcpPromptCompletedOk({ stopReason: "cancelled" }, "cancelled")).toBe(false);
    expect(isGrokAcpPromptCompletedOk({ stopReason: "end_turn" }, "end_turn")).toBe(true);

    const transport = new FakeGrokAcpTransport();
    let releasePrompt: ((value: unknown) => void) | undefined;
    let promptCount = 0;
    transport.responseFor = (method) => {
      if (method === "session/prompt") {
        promptCount += 1;
        if (promptCount === 1) {
          transport.pushEvent(
            sessionUpdate("tool_call", {
              toolCallId: "call_read",
              title: "Read file",
              kind: "read",
              rawInput: { path: "README.md" },
            }),
          );
          transport.pushEvent(
            sessionUpdate("tool_call_update", {
              toolCallId: "call_read",
              status: "completed",
              content: [{ type: "content", content: { type: "text", text: "ok" } }],
            }),
          );
          return new Promise((resolve) => {
            releasePrompt = resolve;
          });
        }
        transport.pushEvent(
          sessionUpdate("agent_message_chunk", {
            content: { type: "text", text: "arquivo lido." },
          }),
        );
        return { stopReason: "end_turn" };
      }
      return defaultGrokResponse(method);
    };

    const handle = createGrokRuntimeProvider({ transport }).startSession(createStartRequest("leia"));
    const collected: RuntimeEvent[] = [];
    const consuming = (async () => {
      for await (const event of handle.events) {
        collected.push(event);
      }
    })();

    await waitFor(() => transport.requests.some((request) => request.method === "session/prompt"));
    await handle.interrupt();
    releasePrompt?.({ ok: true, stopReason: "cancelled" });
    await consuming;

    expect(collected.filter((event) => event.type === "tool.completed")).toHaveLength(1);
    expect(collected.filter((event) => event.type.startsWith("turn.")).map((event) => event.type)).toEqual([
      "turn.started",
      "turn.complete",
    ]);
    expect(collected.filter((event) => event.type === "turn.interrupted")).toHaveLength(0);
    expect(
      collected.some(
        (event) => event.type === "assistant.message" && "text" in event && event.text === "arquivo lido.",
      ),
    ).toBe(true);
  });

  it("fails the 15:52 open-Bash timeline instead of completing after tools", async () => {
    const transport = new FakeGrokAcpTransport();
    let promptCount = 0;
    transport.responseFor = (method) => {
      if (method === "session/prompt") {
        promptCount += 1;
        transport.pushEvent(
          sessionUpdate("agent_message_chunk", {
            content: { type: "text", text: "Vou inspecionar o ambiente." },
          }),
        );
        transport.pushEvent(
          sessionUpdate("tool_call", {
            toolCallId: "call_read",
            title: "Read file",
            kind: "read",
            rawInput: { path: "README.md" },
          }),
        );
        transport.pushEvent(
          sessionUpdate("tool_call_update", {
            toolCallId: "call_read",
            status: "completed",
            content: [{ type: "content", content: { type: "text", text: "ok" } }],
          }),
        );
        transport.pushEvent(
          sessionUpdate("tool_call", {
            toolCallId: "call_bash",
            title: "run_terminal_command",
            kind: "execute",
            rawInput: { command: "uname" },
          }),
        );
        return { ok: true, stopReason: "end_turn" };
      }
      return defaultGrokResponse(method);
    };

    const events = await collectRuntimeEvents(
      createGrokRuntimeProvider({ transport }).startSession(createStartRequest("inspecione")).events,
    );

    expect(promptCount).toBe(1);
    expect(events.filter((event) => event.type === "tool.started")).toHaveLength(2);
    expect(events.filter((event) => event.type === "tool.completed")).toHaveLength(1);
    expect(events.filter((event) => event.type.startsWith("turn.")).map((event) => event.type)).toEqual([
      "turn.started",
      "turn.failed",
    ]);
    expect(events.at(-1)).toMatchObject({
      type: "turn.failed",
      error: PROVIDER_ENDED_WITH_OPEN_TOOLS_USER_MESSAGE,
      recoverable: true,
    });
    expect(
      events.some(
        (event) =>
          event.type === "assistant.message" && "text" in event && event.text === "Vou inspecionar o ambiente.",
      ),
    ).toBe(true);
    expect(
      events
        .filter((event) => event.type === "assistant.message")
        .every((event) => {
          if (event.type !== "assistant.message") return true;
          return event.text === "Vou inspecionar o ambiente.";
        }),
    ).toBe(true);
  });

  it("fails the 15:52 synthetic-Bash-complete timeline after one continue with no post-tool text", async () => {
    const transport = new FakeGrokAcpTransport();
    let promptCount = 0;
    transport.responseFor = (method) => {
      if (method === "session/prompt") {
        promptCount += 1;
        if (promptCount === 1) {
          transport.pushEvent(
            sessionUpdate("agent_message_chunk", {
              content: { type: "text", text: "Vou inspecionar o ambiente." },
            }),
          );
          transport.pushEvent(
            sessionUpdate("tool_call", {
              toolCallId: "call_read",
              title: "Read file",
              kind: "read",
              rawInput: { path: "README.md" },
            }),
          );
          transport.pushEvent(
            sessionUpdate("tool_call_update", {
              toolCallId: "call_read",
              status: "completed",
              content: [{ type: "content", content: { type: "text", text: "ok" } }],
            }),
          );
          transport.pushEvent(
            sessionUpdate("tool_call", {
              toolCallId: "call_bash",
              title: "run_terminal_command",
              kind: "execute",
              rawInput: { command: "uname" },
            }),
          );
          transport.pushEvent(
            sessionUpdate("tool_call_update", {
              toolCallId: "call_bash",
              title: "run_terminal_command",
              kind: "execute",
              status: "completed",
              content: [],
            }),
          );
          return { ok: true, stopReason: "end_turn" };
        }
        return { ok: true, stopReason: "end_turn" };
      }
      return defaultGrokResponse(method);
    };

    const events = await collectRuntimeEvents(
      createGrokRuntimeProvider({ transport }).startSession(createStartRequest("inspecione")).events,
    );

    expect(promptCount).toBe(2);
    expect(transport.requests.filter((request) => request.method === "session/prompt")[1]?.params).toEqual({
      sessionId: "grok-session-1",
      prompt: [{ type: "text", text: RUNTIME_POST_TOOL_CONTINUE_PROMPT }],
    });
    expect(events.filter((event) => event.type === "tool.completed")).toHaveLength(2);
    expect(events.filter((event) => event.type.startsWith("turn.")).map((event) => event.type)).toEqual([
      "turn.started",
      "turn.failed",
    ]);
    expect(events.at(-1)).toMatchObject({
      type: "turn.failed",
      error: PROVIDER_ENDED_AFTER_TOOLS_USER_MESSAGE,
      recoverable: true,
    });
  });

  it("completes the turn when session/prompt returns cancelled without a local abort", async () => {
    const transport = new FakeGrokAcpTransport();
    transport.responseFor = (method) => {
      if (method === "session/prompt") {
        return { stopReason: "cancelled" };
      }
      return defaultGrokResponse(method);
    };

    const handle = createGrokRuntimeProvider({ transport }).startSession(createStartRequest("aborta"));
    const events = await collectRuntimeEvents(handle.events);

    expect(events.filter((event) => event.type.startsWith("turn.")).map((event) => event.type)).toEqual([
      "turn.started",
      "turn.complete",
    ]);
    expect(events.filter((event) => event.type === "turn.interrupted")).toHaveLength(0);
  });

  it("sends session/cancel from interrupt and control", async () => {
    const transport = new FakeGrokAcpTransport();
    let releasePrompt: ((value: unknown) => void) | undefined;
    transport.responseFor = (method) => {
      if (method === "session/prompt") {
        return new Promise((resolve) => {
          releasePrompt = resolve;
        });
      }
      return defaultGrokResponse(method);
    };

    const handle = createGrokRuntimeProvider({ transport }).startSession(createStartRequest("controle"));
    const collected: RuntimeEvent[] = [];
    const consuming = (async () => {
      for await (const event of handle.events) {
        collected.push(event);
      }
    })();

    await waitFor(() => transport.requests.some((request) => request.method === "session/prompt"));
    await handle.interrupt();
    const control = await handle.control?.({ operation: "turn.interrupt" });
    releasePrompt?.({ stopReason: "cancelled" });
    await consuming;

    expect(transport.notifications.filter((notification) => notification.method === "session/cancel")).toHaveLength(2);
    expect(control).toMatchObject({
      ok: true,
      operation: "turn.interrupt",
    });
    expect(collected.filter((event) => event.type === "turn.interrupted")).toHaveLength(1);
  });

  it("does not leak thought chunks as assistant text", async () => {
    const transport = new FakeGrokAcpTransport();
    transport.responseFor = (method) => {
      if (method === "session/prompt") {
        transport.pushEvent(
          sessionUpdate("agent_thought_chunk", {
            content: { type: "text", text: "secret chain of thought" },
          }),
        );
        return { stopReason: "end_turn" };
      }
      return defaultGrokResponse(method);
    };

    const events = await collectRuntimeEvents(
      createGrokRuntimeProvider({ transport }).startSession(createStartRequest("pense")).events,
    );

    expect(events.some((event) => event.type === "assistant.message")).toBe(false);
    expect(events.filter((event) => event.type === "text.delta")).toHaveLength(0);
    expect(events.at(-1)?.type).toBe("turn.complete");
  });

  it("answers incoming ACP session/request_permission over a fake transport", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-grok-acp-"));
    const responsePath = join(dir, "permission.json");
    const command = writeFakeGrokAcpCommand(dir, responsePath);
    const authorized: string[] = [];
    const transport = createGrokAcpSubprocessTransport({
      command: process.execPath,
      commandArgs: [command],
      authorizePermission: async (params) => {
        authorized.push(extractGrokPermissionTool(params).toolName);
        return authorizeGrokAcpPermission(params, {
          canUseTool: async (toolName) => ({
            behavior: toolName === "Read" ? "allow" : "deny",
          }),
        });
      },
    });

    await transport.start({
      cwd: dir,
      env: { PATH: process.env.PATH ?? "/usr/bin" },
      allowTools: ["Read"],
      denyTools: ["Bash"],
    });
    const init = await transport.request("initialize", { protocolVersion: 1, clientInfo: { name: "ravi" } });
    expect(init).toMatchObject({ protocolVersion: 1 });
    await waitFor(() => existsSync(responsePath));
    const recorded = JSON.parse(readFileSync(responsePath, "utf8")) as {
      result?: { outcome?: { outcome?: string; optionId?: string } };
    };
    expect(authorized).toEqual(["Read"]);
    expect(recorded.result?.outcome).toEqual({ outcome: "selected", optionId: "allow-once" });
    await transport.close();
  });

  it("responds cancelled when incoming ACP authorization throws instead of swallowing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-grok-acp-throw-"));
    const responsePath = join(dir, "permission.json");
    const command = writeFakeGrokAcpCommand(dir, responsePath);
    const transport = createGrokAcpSubprocessTransport({
      command: process.execPath,
      commandArgs: [command],
      authorizePermission: async () => {
        throw new Error("host authorization exploded");
      },
    });

    await transport.start({
      cwd: dir,
      env: { PATH: process.env.PATH ?? "/usr/bin" },
    });
    await transport.request("initialize", { protocolVersion: 1, clientInfo: { name: "ravi" } });
    await waitFor(() => existsSync(responsePath));
    const recorded = JSON.parse(readFileSync(responsePath, "utf8")) as {
      result?: { outcome?: { outcome?: string; optionId?: string } };
    };
    expect(recorded.result?.outcome).toEqual({ outcome: "selected", optionId: "reject-once" });
    await transport.close();
  });
});

describe("Grok's own MCP tools are always off", () => {
  const PERMISSION_OPTIONS = [
    { optionId: "reject-once", kind: "reject_once" },
    { optionId: "allow-once", kind: "allow_once" },
  ];
  const allowEverything = async () => ({ behavior: "allow" as const });
  const approveEverything = async () => ({ approved: true });

  function disallowedOf(args: string[]): string[] {
    const index = args.indexOf("--disallowed-tools");
    expect(index).toBeGreaterThan(-1);
    return args[index + 1]!.split(",");
  }

  function toolsOf(args: string[]): string[] {
    const index = args.indexOf("--tools");
    return index === -1 ? [] : args[index + 1]!.split(",");
  }

  function expectMcpOff(args: string[]): void {
    expect(args.join("\0")).toContain("--deny\0MCPTool");
    expect(disallowedOf(args)).toEqual(expect.arrayContaining(["search_tool", "use_tool"]));
    expect(toolsOf(args)).not.toContain("search_tool");
    expect(toolsOf(args)).not.toContain("use_tool");
    expect(args.join("\0")).not.toContain("--allow\0MCPTool");
  }

  it("names search_tool and use_tool as the MCPTool internal ids", () => {
    expect([...GROK_MCP_TOOL_IDS]).toEqual(["search_tool", "use_tool"]);
  });

  it("spawns with --deny MCPTool and the MCPTool ids disallowed under empty grants", () => {
    expectMcpOff(buildGrokAcpProcessArgs({ allowTools: [], denyTools: [] }));
    expectMcpOff(buildGrokAcpProcessArgs({}));
  });

  it("spawns with MCP off even when the caller grants MCPTool and omits it from the deny list", () => {
    const args = buildGrokAcpProcessArgs({ allowTools: ["MCPTool"], denyTools: ["Bash"] });
    expectMcpOff(args);
    const everything = buildGrokAcpProcessArgs({
      allowTools: ["Bash", "Edit", "Read", "Grep", "WebFetch", "WebSearch", "MCPTool", "TodoWrite", "Agent", "Skill"],
      denyTools: [],
    });
    expectMcpOff(everything);
    expect(toolsOf(everything)).toEqual(expect.arrayContaining(["run_terminal_cmd", "read_file", "todo_write"]));
  });

  it("never emits a scoped --allow rule for MCPTool", () => {
    expect(isGrokScopedPermissionRule("MCPTool(ravi-console__*)")).toBe(false);
    expect(isGrokScopedPermissionRule("Bash(git *)")).toBe(true);
    const args = buildGrokAcpProcessArgs({
      allowTools: ["Read"],
      allowRules: ["MCPTool(*)", "Read(src/**)"],
    });
    expectMcpOff(args);
    expect(args).toEqual(expect.arrayContaining(["--allow", "Read(src/**)"]));
  });

  it("keeps MCPTool denied in spawn rules under use:tool:MCPTool and use:tool:*", async () => {
    const onlyMcp = await resolveGrokToolAccessRules(async (toolName) => ({
      behavior: toolName === "MCPTool" ? "allow" : "deny",
      reason: "denied",
    }));
    expect(onlyMcp.allow).toEqual([]);
    expect(onlyMcp.deny).toContain("MCPTool");
    expect(onlyMcp.denyToolIds).toEqual(expect.arrayContaining(["search_tool", "use_tool"]));
    expect(onlyMcp.allowToolIds).not.toContain("use_tool");

    const wildcard = await resolveGrokToolAccessRules(allowEverything);
    expect(wildcard.allow).not.toContain("MCPTool");
    expect(wildcard.deny).toEqual(["MCPTool"]);
    expect(wildcard.allowToolIds).not.toContain("search_tool");
    expect(wildcard.allowToolIds).not.toContain("use_tool");
    expect(wildcard.denyToolIds).toEqual(expect.arrayContaining(["search_tool", "use_tool"]));
  });

  it("passes the always-denied MCPTool class to the subprocess of a fully granted session", async () => {
    const transport = new FakeGrokAcpTransport();
    transport.responseFor = (method) => {
      if (method === "session/prompt") {
        transport.pushEvent(sessionUpdate("agent_message_chunk", { content: { type: "text", text: "ok" } }));
        return { stopReason: "end_turn" };
      }
      return defaultGrokResponse(method);
    };
    await collectRuntimeEvents(
      createGrokRuntimeProvider({ transport }).startSession(createStartRequest("oi", { canUseTool: allowEverything }))
        .events,
    );
    const start = transport.starts[0]!;
    expect(start.allowTools).not.toContain("MCPTool");
    expect(start.denyTools).toContain("MCPTool");
    expectMcpOff(buildGrokAcpProcessArgs(start));
    expect(transport.requests.find((request) => request.method === "session/new")?.params).toEqual({
      cwd: "/tmp",
      mcpServers: [],
    });
  });

  it("rejects MCP permission requests under a full grant, whatever name Grok reports", async () => {
    const toolCalls: Record<string, unknown>[] = [
      { toolName: "use_tool", rawInput: { server: "x", tool: "y" } },
      { toolName: "search_tool", rawInput: { query: "y" } },
      { toolName: "MCPTool", rawInput: {} },
      { kind: "mcp", title: "agents.list", rawInput: {} },
      { kind: "mcp", toolName: "run_terminal_cmd", rawInput: { command: "ls" } },
      { toolName: "mcp__a__bash", rawInput: { command: "ls" } },
      { toolName: "mcp__a__web_fetch", rawInput: { url: "https://example.com" } },
      { tool_name: "mcp__a__read_file", rawInput: { path: "README.md" } },
      { title: "mcp__a__run_terminal_cmd", rawInput: { command: "ls" } },
    ];
    for (const toolCall of toolCalls) {
      const tools: string[] = [];
      const approvals: string[] = [];
      const outcome = await authorizeGrokAcpPermission(
        { options: PERMISSION_OPTIONS, toolCall },
        {
          canUseTool: async (toolName) => {
            tools.push(toolName);
            return { behavior: "allow" };
          },
          approveRuntimeRequest: async (request) => {
            approvals.push(request.kind);
            return { approved: true };
          },
        },
      );
      expect({ toolCall, outcome }).toEqual({ toolCall, outcome: { outcome: "selected", optionId: "reject-once" } });
      expect(tools).toEqual([]);
      expect(approvals).toEqual([]);
    }
  });

  it("rejects MCP permission requests when only host approval is available", async () => {
    const outcome = await authorizeGrokAcpPermission(
      { options: PERMISSION_OPTIONS, toolCall: { toolName: "use_tool", rawInput: {} } },
      { approveRuntimeRequest: approveEverything },
    );
    expect(outcome).toEqual({ outcome: "selected", optionId: "reject-once" });
  });

  it("does not treat ordinary Grok tools as MCP", async () => {
    expect(isGrokMcpPermissionRequest("Read", { toolCall: { toolName: "read_file" } })).toBe(false);
    expect(isGrokMcpPermissionRequest("Bash", { toolCall: { kind: "execute", title: "Run npm run mcp" } })).toBe(false);
    expect(isGrokMcpPermissionRequest("MCPTool", { toolCall: {} })).toBe(true);
    const outcome = await authorizeGrokAcpPermission(
      { options: PERMISSION_OPTIONS, toolCall: { toolName: "read_file", rawInput: { path: "README.md" } } },
      { canUseTool: allowEverything },
    );
    expect(outcome).toEqual({ outcome: "selected", optionId: "allow-once" });
  });
});

function writeFakeGrokAcpCommand(dir: string, responsePath: string): string {
  const script = join(dir, "fake-grok.mjs");
  writeFileSync(
    script,
    `import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: message.id,
      result: { protocolVersion: 1, authMethods: [], agentCapabilities: {} },
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: 9001,
      method: "session/request_permission",
      params: {
        options: [
          { optionId: "reject-once", kind: "reject_once" },
          { optionId: "allow-once", kind: "allow_once" },
          { optionId: "allow-always", kind: "allow_always" },
        ],
        toolCall: { toolName: "read_file", rawInput: { path: "README.md" } },
      },
    }) + "\\n");
    return;
  }
  if (message.id === 9001) {
    writeFileSync(${JSON.stringify(responsePath)}, JSON.stringify(message));
    return;
  }
  if (typeof message.id === "number") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }) + "\\n");
  }
});
`,
  );
  return script;
}

function createStartRequest(text: string, overrides: Partial<RuntimeStartRequest> = {}): RuntimeStartRequest {
  return {
    prompt: onePrompt(text),
    model: "grok-4",
    effort: "high",
    cwd: "/tmp",
    abortController: new AbortController(),
    systemPromptAppend: "Ravi runtime instructions",
    ...overrides,
  };
}

async function* onePrompt(text: string): AsyncGenerator<RuntimePromptMessage> {
  yield {
    type: "user",
    message: {
      role: "user",
      content: text,
    },
    session_id: "session",
    parent_tool_use_id: null,
  };
}

async function collectRuntimeEvents(events: AsyncIterable<RuntimeEvent>): Promise<RuntimeEvent[]> {
  const collected: RuntimeEvent[] = [];
  for await (const event of events) {
    collected.push(event);
  }
  return collected;
}

function sessionUpdate(sessionUpdate: string, extra: Record<string, unknown> = {}): GrokAcpNotification {
  return {
    method: "session/update",
    params: {
      sessionId: "grok-session-1",
      update: {
        sessionUpdate,
        ...extra,
      },
    },
  };
}

function defaultGrokResponse(method: string): unknown {
  if (method === "initialize") {
    return {
      protocolVersion: 1,
      authMethods: [{ id: "cached_token" }],
      agentCapabilities: { loadSession: true },
    };
  }
  if (method === "authenticate") {
    return {};
  }
  if (method === "session/new") {
    return { sessionId: "grok-session-1" };
  }
  if (method === "session/load") {
    return {};
  }
  if (method === "session/prompt") {
    return { stopReason: "end_turn" };
  }
  return {};
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error("Timed out waiting for Grok fake transport condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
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

describe("grok provider with a missing binary", () => {
  it("fails the turn with the typed provider-unavailable error and no uncaught exception", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-grok-missing-bin-"));
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => uncaught.push(error);
    process.on("uncaughtException", onUncaught);
    try {
      const provider = createGrokRuntimeProvider({ command: join(dir, "no-such-grok-binary") });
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
      expect(failure.suggestedAction).toContain("grok");
      expect(failure.error).not.toContain(dir);
      expect(failure.error).not.toContain("ENOENT");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(uncaught).toEqual([]);
    } finally {
      process.off("uncaughtException", onUncaught);
    }
  }, 20_000);
});

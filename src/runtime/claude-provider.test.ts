import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { RaviNativeMcpServerConfig } from "./native-tools.js";
import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { logger } from "../utils/logger.js";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import type {
  RuntimeEvent,
  RuntimeGatewayMcpServers,
  RuntimeReportedMcpServers,
  RuntimeStartRequest,
} from "./types.js";

let nextMessages: any[] = [];
let queryCalls: Array<{ prompt: unknown; options: Record<string, unknown> }> = [];
let querySetModelCalls: Array<string | undefined> = [];
let queryCloseCalls = 0;
let onQueryCreated: (() => void) | undefined;
let queryGate: Promise<void> | null = null;
let releaseQueryGate: (() => void) | null = null;

mock.module("@anthropic-ai/claude-agent-sdk", () => ({
  createSdkMcpServer: (config: Record<string, unknown>) => ({
    type: "sdk",
    name: config.name ?? "mock",
    instance: {
      connect: async () => {},
      close: async () => {},
    },
  }),
  query: (input: { prompt: unknown; options: Record<string, unknown> }) => {
    queryCalls.push(input);
    onQueryCreated?.();
    const messages = [...nextMessages];
    return {
      interrupt: async () => {},
      setModel: async (model?: string) => {
        querySetModelCalls.push(model);
      },
      close: () => {
        queryCloseCalls++;
        releaseQueryGate?.();
      },
      async *[Symbol.asyncIterator]() {
        if (queryGate) {
          await queryGate;
        }
        for (const message of messages) {
          yield await (typeof message === "function" ? message() : message);
        }
      },
    };
  },
  tool: (name: string, description: string, inputSchema: unknown, handler: unknown, options?: unknown) => ({
    name,
    description,
    inputSchema,
    handler,
    options,
  }),
}));

const {
  buildClaudeCodeEnvironment,
  buildClaudeQueryOptions,
  checkClaudeInitMcpServers,
  claudeCodeReadsProjectInstructionsHere,
  CLAUDE_STREAM_ACTIVITY_INTERVAL_MS,
  createClaudeRuntimeProvider,
  normalizeClaudeEvents,
} = await import("./claude-provider.js");

function makeStartRequest(
  messages: RuntimeStartRequest["prompt"],
  overrides: Partial<RuntimeStartRequest> = {},
): RuntimeStartRequest {
  return {
    prompt: messages,
    model: "claude-sonnet",
    cwd: "/tmp/ravi-claude",
    abortController: new AbortController(),
    systemPromptAppend: "",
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

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("createClaudeRuntimeProvider", () => {
  let tempDir: string | null = null;

  afterEach(() => {
    nextMessages = [];
    queryCalls = [];
    querySetModelCalls = [];
    queryCloseCalls = 0;
    onQueryCreated = undefined;
    queryGate = null;
    releaseQueryGate = null;
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it("bootstraps Claude settings and env", () => {
    tempDir = mkdtempSync(join(tmpdir(), "ravi-claude-provider-"));
    const provider = createClaudeRuntimeProvider();

    const prepared = provider.prepareSession?.({
      agentId: "main",
      cwd: tempDir,
    });

    const settingsPath = join(tempDir, ".claude", "settings.json");
    expect(existsSync(settingsPath)).toBe(true);
    expect(prepared).toEqual({
      env: {
        CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "1",
        CLAUDECODE: "",
      },
    });

    const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(settings.PermissionRequest[0].matcher).toBe("*");
  });

  it("advertises the allowlisted canonical app builder through the Claude plugin", () => {
    const provider = createClaudeRuntimeProvider();
    const pluginPath = join(import.meta.dir, "..", "plugins", "internal", "ravi-dev");
    const session = provider.startSession(
      makeStartRequest(
        (async function* () {
          yield {
            type: "user" as const,
            message: { role: "user" as const, content: "build an app" },
            session_id: "",
            parent_tool_use_id: null,
          };
        })(),
        {
          plugins: [{ type: "local", path: pluginPath }],
          allowedSkills: ["ravi-dev-app-creator"],
        },
      ),
    );

    expect(session.skillVisibility?.loadedSkills).toEqual([]);
    expect(session.skillVisibility?.skills).toEqual([
      expect.objectContaining({
        id: "app-creator",
        provider: "claude",
        state: "advertised",
        confidence: "declared",
        source: "plugin:ravi-dev/app-creator",
      }),
    ]);
  });

  it("closes the active Claude SDK query idempotently", async () => {
    nextMessages = [{ type: "result", subtype: "success", session_id: "claude-session-close" }];
    queryGate = new Promise<void>((resolve) => {
      releaseQueryGate = resolve;
    });

    const provider = createClaudeRuntimeProvider();
    const session = provider.startSession(
      makeStartRequest(
        (async function* () {
          yield {
            type: "user" as const,
            message: { role: "user" as const, content: "close" },
            session_id: "",
            parent_tool_use_id: null,
          };
        })(),
      ),
    );

    const eventsPromise = collectEvents(session.events);
    await waitFor(() => queryCalls.length === 1);
    await session.close?.();
    await session.close?.();
    await eventsPromise;

    expect(queryCloseCalls).toBe(1);
  });

  it("normalizes assistant/tool/result events", async () => {
    nextMessages = [
      {
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "Hello from Claude" },
            { type: "tool_use", id: "tool_1", name: "Read", input: { file_path: "README.md" } },
          ],
        },
      },
      {
        type: "user",
        message: {
          content: [{ type: "tool_result", tool_use_id: "tool_1", content: "file contents", is_error: false }],
        },
      },
      {
        type: "result",
        subtype: "success",
        session_id: "claude-session-1",
        usage: {
          input_tokens: 10,
          output_tokens: 4,
          cache_read_input_tokens: 2,
          cache_creation_input_tokens: 1,
        },
      },
    ];

    const provider = createClaudeRuntimeProvider();
    const session = provider.startSession(
      makeStartRequest(
        (async function* () {
          yield {
            type: "user" as const,
            message: { role: "user" as const, content: "hello" },
            session_id: "",
            parent_tool_use_id: null,
          };
        })(),
      ),
    );

    const events = await collectEvents(session.events);
    const toolStarted = findEventsByType(events, "tool.started").at(0);
    const assistantMessages = findEventsByType(events, "assistant.message");
    const toolCompleted = findEventsByType(events, "tool.completed").at(0);
    const completions = findEventsByType(events, "turn.complete");

    expect(toolStarted?.toolUse).toEqual({
      id: "tool_1",
      name: "Read",
      input: { file_path: "README.md" },
    });
    expect(assistantMessages.map((event) => event.text)).toContain("Hello from Claude");
    expect(toolCompleted?.toolUseId).toBe("tool_1");
    expect(toolCompleted?.content).toBe("file contents");
    expect(completions[0]?.providerSessionId).toBe("claude-session-1");
    expect(completions[0]?.session).toMatchObject({
      params: {
        sessionId: "claude-session-1",
        skillVisibility: {
          loadedSkills: [],
          skills: [],
        },
      },
      displayId: "claude-session-1",
    });
    expect(completions[0]?.execution).toEqual({
      provider: "anthropic",
      model: null,
      billingType: "api",
    });
    expect(completions[0]?.usage.cacheReadTokens).toBe(2);
    expect(completions[0]?.usage.cacheCreationTokens).toBe(1);
  });

  it("maps error results into turn.failed", async () => {
    nextMessages = [
      {
        type: "result",
        subtype: "error_during_execution",
        session_id: "claude-session-2",
        errors: ["Tool execution failed"],
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    ];

    const provider = createClaudeRuntimeProvider();
    const session = provider.startSession(
      makeStartRequest(
        (async function* () {
          yield {
            type: "user" as const,
            message: { role: "user" as const, content: "hello" },
            session_id: "",
            parent_tool_use_id: null,
          };
        })(),
      ),
    );

    const events = await collectEvents(session.events);
    const failures = findEventsByType(events, "turn.failed");

    expect(failures).toHaveLength(1);
    expect(failures[0]?.error).toContain("Tool execution failed");
    expect(findEventsByType(events, "turn.complete")).toHaveLength(0);
  });

  const runSingleTurn = async () => {
    const provider = createClaudeRuntimeProvider();
    const session = provider.startSession(
      makeStartRequest(
        (async function* () {
          yield {
            type: "user" as const,
            message: { role: "user" as const, content: "hello" },
            session_id: "",
            parent_tool_use_id: null,
          };
        })(),
      ),
    );
    return collectEvents(session.events);
  };

  const zeroUsage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };

  it("keeps measured usage on failed results and leaves unmeasured usage absent", async () => {
    nextMessages = [
      {
        type: "result",
        subtype: "error_during_execution",
        errors: ["interrupted"],
        usage: { input_tokens: 23, output_tokens: 9, cache_read_input_tokens: 4 },
      },
    ];
    const measured = await runSingleTurn();
    expect(findEventsByType(measured, "turn.failed")[0]?.usage).toMatchObject({
      inputTokens: 23,
      outputTokens: 9,
      cacheReadTokens: 4,
    });
    nextMessages = [{ type: "result", subtype: "error_during_execution", errors: ["interrupted"] }];
    expect(findEventsByType(await runSingleTurn(), "turn.failed")[0]?.usage).toBeUndefined();
  });

  it("fails the turn on Claude assistant error frames instead of delivering them as replies", async () => {
    nextMessages = [
      {
        type: "assistant",
        error: "rate_limit",
        session_id: "claude-session-rate-limit",
        message: {
          content: [{ type: "text", text: "You're out of extra usage · resets Aug 24 at 6am (America/Sao_Paulo)" }],
        },
      },
      {
        type: "result",
        subtype: "success",
        is_error: false,
        session_id: "claude-session-rate-limit",
        usage: zeroUsage,
      },
    ];

    const events = await runSingleTurn();
    const failures = findEventsByType(events, "turn.failed");

    expect(findEventsByType(events, "assistant.message")).toHaveLength(0);
    expect(findEventsByType(events, "turn.complete")).toHaveLength(0);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      error: "Claude provider error (rate_limit): You're out of extra usage · resets Aug 24 at 6am (America/Sao_Paulo)",
      recoverable: true,
      rawEvent: { type: "assistant", error: "rate_limit" },
    });
  });

  it.each([
    ["authentication_failed", "Invalid API key · Fix external API key"],
    ["oauth_org_not_allowed", "Your organization does not allow this OAuth client"],
    ["billing_error", "Credit balance is too low"],
  ])("marks Claude %s assistant errors as non-recoverable failures", async (code, text) => {
    nextMessages = [
      { type: "assistant", error: code, message: { content: [{ type: "text", text }] } },
      { type: "result", subtype: "success", is_error: false, usage: zeroUsage },
    ];

    const events = await runSingleTurn();

    expect(findEventsByType(events, "assistant.message")).toHaveLength(0);
    expect(findEventsByType(events, "turn.complete")).toHaveLength(0);
    expect(findEventsByType(events, "turn.failed")).toEqual([
      expect.objectContaining({ error: `Claude provider error (${code}): ${text}`, recoverable: false }),
    ]);
  });

  it("keeps Claude login stubs verbatim so the host login-stub path owns them", async () => {
    nextMessages = [
      {
        type: "assistant",
        error: "authentication_failed",
        message: { content: [{ type: "text", text: "Not logged in · Please run /login" }] },
      },
      { type: "result", subtype: "success", is_error: false, usage: zeroUsage },
    ];

    const events = await runSingleTurn();

    expect(findEventsByType(events, "turn.failed")).toEqual([
      expect.objectContaining({ error: "Not logged in · Please run /login", recoverable: false }),
    ]);
  });

  it("does not fail the turn on max_output_tokens assistant frames", async () => {
    nextMessages = [
      {
        type: "assistant",
        error: "max_output_tokens",
        message: { content: [{ type: "text", text: "partial answer" }] },
      },
      { type: "result", subtype: "success", is_error: false, session_id: "claude-session-max", usage: zeroUsage },
    ];

    const events = await runSingleTurn();

    expect(findEventsByType(events, "assistant.message")).toEqual([
      expect.objectContaining({ text: "partial answer" }),
    ]);
    expect(findEventsByType(events, "turn.failed")).toHaveLength(0);
    expect(findEventsByType(events, "turn.complete")).toHaveLength(1);
  });

  it.each([
    [429, true],
    [529, true],
    [401, false],
  ])("treats a success result with is_error and api_error_status %d as a failed turn", async (status, recoverable) => {
    nextMessages = [
      {
        type: "result",
        subtype: "success",
        is_error: true,
        api_error_status: status,
        result: "You're out of extra usage",
        session_id: "claude-session-error-success",
        usage: zeroUsage,
      },
    ];

    const events = await runSingleTurn();

    expect(findEventsByType(events, "turn.complete")).toHaveLength(0);
    expect(findEventsByType(events, "turn.failed")).toEqual([
      expect.objectContaining({
        error: `Claude provider error (http_${status}): You're out of extra usage`,
        recoverable,
        rawEvent: expect.objectContaining({ api_error_status: status }),
      }),
    ]);
  });

  it("treats an is_error success result without a status as a failed turn", async () => {
    nextMessages = [
      { type: "result", subtype: "success", is_error: true, result: "API Error: Connection error.", usage: zeroUsage },
    ];

    const events = await runSingleTurn();

    expect(findEventsByType(events, "turn.complete")).toHaveLength(0);
    expect(findEventsByType(events, "turn.failed")).toEqual([
      expect.objectContaining({ error: "Claude turn failed: API Error: Connection error.", recoverable: true }),
    ]);
  });

  it("completes a recovered success result that still carries a stale api_error_status", async () => {
    // The SDK retried a 429 and recovered: the turn succeeded, so `is_error` is
    // false even though the last API error status is still reported.
    nextMessages = [
      {
        type: "result",
        subtype: "success",
        is_error: false,
        api_error_status: 429,
        result: "final answer",
        session_id: "claude-session-recovered",
        usage: zeroUsage,
      },
    ];

    const events = await runSingleTurn();

    expect(findEventsByType(events, "turn.failed")).toHaveLength(0);
    expect(findEventsByType(events, "turn.complete")).toEqual([
      expect.objectContaining({ providerSessionId: "claude-session-recovered" }),
    ]);
  });

  function heldFrame() {
    let send!: (frame: unknown) => void;
    const frame = new Promise<unknown>((resolve) => {
      send = resolve;
    });
    return { frame, send };
  }

  const terminalDeny = {
    continue: false,
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: "Turn already ended",
    },
  };

  it("forwards a session abort during query creation before the listener is registered", async () => {
    const abortController = new AbortController();
    onQueryCreated = () => abortController.abort();
    const session = createClaudeRuntimeProvider().startSession(
      makeStartRequest(
        (async function* () {
          yield {
            type: "user" as const,
            message: { role: "user" as const, content: "first" },
            session_id: "",
            parent_tool_use_id: null,
          };
        })(),
        { abortController },
      ),
    );
    await collectEvents(session.events);
    expect(queryCalls).toHaveLength(1);
    expect((queryCalls[0]!.options.abortController as AbortController).signal.aborted).toBe(true);
    await session.close?.();
  });

  it("keeps an anonymous registration with its original reader across resumed queries", async () => {
    const held = heldFrame();
    const start = { type: "system", subtype: "task_started", task_id: "same", task_type: "local_bash" };
    const reply = { type: "assistant", message: { content: [{ type: "text", text: "reply" }] } };
    const done = { type: "system", subtype: "task_notification", task_id: "same", status: "completed" };
    const result = { type: "result", subtype: "success", session_id: "shared", usage: zeroUsage };
    const session = createClaudeRuntimeProvider().startSession(
      makeStartRequest(
        (async function* () {
          for (let i = 0; i < 6; i++) {
            nextMessages =
              i === 0 ? [reply, start, result, held.frame] : [reply, start, { ...done, status: "failed" }, result];
            yield {
              type: "user" as const,
              message: { role: "user" as const, content: String(i) },
              session_id: "",
              parent_tool_use_id: null,
            };
          }
        })(),
      ),
    );
    const observed: string[] = [];
    session.observeBackgroundTasks!((signal) =>
      observed.push(signal.kind === "finished" ? signal.status : signal.kind),
    );
    try {
      const events = await collectEvents(session.events);
      expect(findEventsByType(events, "turn.complete")).toHaveLength(6);
      expect(observed).toEqual(["started"]);
      held.send(done);
      await waitFor(() => observed.length === 2);
      expect(observed).toEqual(["started", "completed"]);
    } finally {
      held.send(done);
      await session.close?.();
    }
  });

  it("B6 rejects a nonconsecutive tool replay before assigning a tail", async () => {
    const { watchNativeTasks } = await import("./native-task-watch.js");
    const lifecycle: string[] = [];
    const wakes: string[] = [];
    const watch = watchNativeTasks({
      origin: () => ({
        sessionKey: "child-key",
        ownerAgentId: "main",
        automationRunId: null,
        capturedAt: "start",
        turnAuthority: "unrestricted",
      }),
      holder: {},
      sessionName: "child",
      sessionKey: "child-key",
      current: () => true,
      active: () => true,
      parent: () => undefined,
      record: ({ kind, task }) => lifecycle.push(kind + "/" + task.toolUseId),
      wake: (target) => wakes.push(target),
    });
    const monitor = (tool_use_id: string) => ({
      type: "system",
      subtype: "task_started",
      task_id: "T",
      task_type: "monitor",
      tool_use_id,
    });
    const finish = (tool: string) => ({ ...monitor(tool), subtype: "task_notification", status: "completed" });
    nextMessages = [
      { type: "assistant", message: { content: [{ type: "text", text: "reply" }] } },
      monitor("A"),
      finish("A"),
      monitor("B"),
      finish("B"),
      monitor("A"),
      { type: "result", subtype: "success", session_id: "shared", usage: zeroUsage },
      finish("A"),
    ];
    const session = createClaudeRuntimeProvider().startSession(
      makeStartRequest(
        (async function* () {
          yield {
            type: "user" as const,
            message: { role: "user" as const, content: "one" },
            session_id: "",
            parent_tool_use_id: null,
          };
        })(),
      ),
    );
    session.observeBackgroundTasks!(watch.observe);
    try {
      const events = await collectEvents(session.events);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(lifecycle).toEqual(["started/A", "finished/A", "started/B", "finished/B"]);
      expect(events.filter((event) => event.type === "turn.complete")).toHaveLength(1);
      expect(queryCloseCalls).toBe(0);
      expect(wakes).toEqual([]);
    } finally {
      await session.close?.();
      watch.close();
    }
  });

  it("N6 ignores an anonymous replay after a tool-only task ended in the same query", async () => {
    const start = { type: "system", subtype: "task_started", task_id: "mon", task_type: "monitor" };
    nextMessages = [
      { type: "assistant", message: { content: [{ type: "text", text: "reply" }] } },
      { ...start, tool_use_id: "tool" },
      { ...start, tool_use_id: "tool", subtype: "task_notification", status: "completed" },
      start,
      { type: "result", subtype: "success", session_id: "shared", usage: zeroUsage },
    ];
    const session = createClaudeRuntimeProvider().startSession(
      makeStartRequest(
        (async function* () {
          yield {
            type: "user" as const,
            message: { role: "user" as const, content: "one" },
            session_id: "",
            parent_tool_use_id: null,
          };
        })(),
      ),
    );
    const registrations: string[] = [];
    session.observeBackgroundTasks!((signal) => registrations.push(signal.kind));
    try {
      await collectEvents(session.events);
      expect(registrations).toEqual(["started", "finished"]);
    } finally {
      await session.close?.();
    }
  });

  for (const variant of ["same run", "older run", "tool only", "missing prior run", "newer run"] as const) {
    it(`B4 keeps the owning reader across six queries — ${variant}`, async () => {
      const tails = Array.from({ length: 6 }, () => heldFrame());
      const start = {
        type: "system",
        subtype: "task_started",
        task_id: "mon",
        task_type: "monitor",
        tool_use_id: "tool",
        ...(variant === "tool only" || variant === "missing prior run" ? {} : { run_id: "02" }),
      };
      const copy =
        variant === "missing prior run"
          ? { ...start, run_id: "02" }
          : variant === "older run"
            ? { ...start, run_id: "01" }
            : variant === "newer run"
              ? { ...start, run_id: "03", tool_use_id: "tool3" }
              : start;
      const result = { type: "result", subtype: "success", session_id: "shared", usage: zeroUsage };
      const session = createClaudeRuntimeProvider().startSession(
        makeStartRequest(
          (async function* () {
            for (const [i, tail] of tails.entries()) {
              nextMessages = [
                { type: "assistant", message: { content: [{ type: "text", text: "reply" }] } },
                i ? copy : start,
                result,
                tail.frame,
              ];
              yield {
                type: "user" as const,
                message: { role: "user" as const, content: String(i) },
                session_id: "",
                parent_tool_use_id: null,
              };
            }
          })(),
        ),
      );
      const readers: number[] = [];
      const signals: string[] = [];
      session.observeBackgroundTasks!((signal) => {
        if (signal.kind === "started") readers.push(queryCalls.length - 1);
        signals.push(signal.kind === "finished" ? signal.status : signal.kind);
      });
      const newer = variant === "newer run";
      try {
        let turns = 0;
        for await (const event of session.events) {
          if (event.type !== "turn.complete") continue;
          // End unregistered streams. Keep every actual reader blocked, including
          // any spurious registrations, so a replay bug really hits the limit.
          if (!readers.includes(turns)) tails[turns]!.send({ type: "system", subtype: "idle" });
          turns++;
        }
        expect(turns).toBe(6);
        expect(readers).toEqual(newer ? [0, 1] : [0]);
        expect((queryCalls[0]!.options.abortController as AbortController).signal.aborted).toBeFalse();
        const owner = newer ? copy : start;
        tails[newer ? 1 : 0]!.send({ ...owner, subtype: "task_notification", status: "completed" });
        await waitFor(() => signals.includes("completed"));
        expect(signals).toEqual(newer ? ["started", "started", "completed"] : ["started", "completed"]);
      } finally {
        for (const tail of tails) tail.send(result);
        await session.close?.();
      }
    });
  }

  it("retains four retired queries and closes only the oldest while the next prompt runs", async () => {
    const frames = Array.from({ length: 5 }, () => heldFrame());
    const result = { type: "result", subtype: "success", session_id: "shared", usage: zeroUsage };
    const session = createClaudeRuntimeProvider().startSession(
      makeStartRequest(
        (async function* () {
          for (let i = 0; i <= frames.length; i++) {
            nextMessages =
              i === frames.length
                ? [result]
                : [
                    { type: "system", subtype: "task_started", task_id: String(i), task_type: "local_bash" },
                    result,
                    frames[i]!.frame,
                  ];
            yield {
              type: "user" as const,
              message: { role: "user" as const, content: String(i) },
              session_id: "",
              parent_tool_use_id: null,
            };
          }
        })(),
      ),
    );
    const outcomes: string[] = [];
    session.observeBackgroundTasks!(({ kind, task }) => {
      if (kind !== "started") outcomes.push(kind + "-" + task.taskId);
    });
    try {
      const events = await collectEvents(session.events);
      expect(findEventsByType(events, "turn.complete")).toHaveLength(6);
      expect(queryCloseCalls).toBe(1);
      expect(outcomes).toEqual(["lost-0"]);
      expect(queryCalls.map(({ options }) => (options.abortController as AbortController).signal.aborted)).toEqual([
        true,
        false,
        false,
        false,
        false,
        false,
      ]);
      for (const [i, frame] of frames.entries()) {
        frame.send({ type: "system", subtype: "task_notification", task_id: String(i), status: "completed" });
      }
      await waitFor(() => queryCloseCalls === 5);
      expect(outcomes.sort()).toEqual(["finished-1", "finished-2", "finished-3", "finished-4", "lost-0"]);
    } finally {
      for (const frame of frames) frame.send(result);
      await session.close?.();
    }
  });

  for (const mode of ["expanded list", "same list", "reused context", "session close"] as const) {
    it(`B9 isolates native MCP servers across a pending Monitor with ${mode}`, async () => {
      const sessionAbort = new AbortController();
      const first = heldFrame();
      const tail = heldFrame();
      const second = heldFrame();
      const result = { type: "result", subtype: "success", session_id: "shared", usage: zeroUsage };
      nextMessages = [
        { type: "system", subtype: "task_started", task_id: "watch", task_type: "monitor" },
        first.frame,
        tail.frame,
      ];
      const env = { PATH: "", RAVI_CONTEXT_KEY: "rctx_first" };
      const calls: string[] = [];
      const names = ["media_send"];
      const listed = mock(() => names.map((name) => ({ name, description: name, inputSchema: { type: "object" } })));
      let specReads = 0;
      const session = createClaudeRuntimeProvider().startSession(
        makeStartRequest(
          (async function* () {
            for (const content of ["first", "second"]) {
              if (content === "second") {
                nextMessages = [second.frame];
                if (mode !== "reused context") env.RAVI_CONTEXT_KEY = "rctx_second";
                if (mode === "expanded list") names.push("pages_ship");
              }
              yield {
                type: "user" as const,
                message: { role: "user" as const, content },
                session_id: "",
                parent_tool_use_id: null,
              };
            }
          })(),
          {
            env,
            abortController: sessionAbort,
            mcpServers: {
              get spec() {
                specReads++;
                return { type: "sdk", name: "spec", instance: {} };
              },
            },
            listDynamicTools: listed,
            handleRuntimeToolCall: async ({ toolName }) => {
              calls.push(env.RAVI_CONTEXT_KEY + "/" + toolName);
              return { success: true, contentItems: [] };
            },
          },
        ),
      );
      const clients: Client[] = [];
      async function connect(index: number) {
        await waitFor(() => queryCalls.length === index + 1);
        const servers = queryCalls[index]!.options.mcpServers as { ravi: RaviNativeMcpServerConfig };
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await servers.ravi.instance.connect(serverTransport);
        const client = new Client({ name: "test", version: "1.0.0" });
        clients.push(client);
        await client.connect(clientTransport);
        return client;
      }
      session.observeBackgroundTasks!(() => {});
      const resume = heldFrame();
      let terminal = false;
      const events = (async () => {
        for await (const event of session.events) {
          if (event.type === "turn.complete" && !terminal) {
            terminal = true;
            await resume.frame;
          }
        }
      })();
      const list = async (client: Client) => (await client.listTools()).tools.map((tool) => tool.name);
      const call = (client: Client, name: string) => client.callTool({ name, arguments: {} });
      try {
        const old = await connect(0);
        expect(await list(old)).toEqual(["media_send"]);
        expect((await call(old, "media_send")).isError).toBeFalsy();
        first.send(result);
        await waitFor(() => terminal);
        if (mode === "reused context") {
          // The host can pause on the result before the generator's finally runs.
          expect(await list(old)).toEqual([]);
          expect((await call(old, "media_send")).isError).toBe(true);
        }
        resume.send(null);
        const active = await connect(1);
        expect(queryCloseCalls).toBe(0);
        expect(specReads).toBe(2);
        const reads = listed.mock.calls.length;
        const retired = await list(old);
        const refused = await call(old, "media_send");
        expect({ retired, refused: refused.isError, calls }).toEqual({
          retired: [],
          refused: true,
          calls: ["rctx_first/media_send"],
        });
        if (mode === "expanded list") expect((await call(old, "pages_ship")).isError).toBe(true);
        expect(listed.mock.calls.length).toBe(reads);
        expect(await list(active)).toEqual(names);
        const tool = names.at(-1)!;
        expect((await call(active, tool)).isError).toBeFalsy();
        expect(calls).toEqual(["rctx_first/media_send", env.RAVI_CONTEXT_KEY + "/" + tool]);

        // Revoke before the SDK has emitted the second result.
        const activeReads = listed.mock.calls.length;
        if (mode === "expanded list") env.RAVI_CONTEXT_KEY = "rctx_third";
        else if (mode === "same list") await session.interrupt();
        else if (mode === "session close") {
          await session.close!();
          expect(queryCloseCalls).toBe(2); // The pending Monitor and the active query.
          expect(sessionAbort.signal.aborted).toBe(false);
        } else sessionAbort.abort();
        expect(await list(active)).toEqual([]);
        if (mode === "expanded list") env.RAVI_CONTEXT_KEY = "rctx_second";
        expect((await call(active, tool)).isError).toBe(true);
        expect(listed.mock.calls.length).toBe(activeReads);
        expect(calls).toHaveLength(2);
      } finally {
        resume.send(null);
        first.send(result);
        tail.send({ type: "system", subtype: "task_notification", task_id: "watch", status: "completed" });
        second.send(result);
        await events;
        await session.close?.();
        for (const client of clients) await client.close();
      }
    });
  }

  for (const action of ["abort session", "abort retired query", "finish task"] as const) {
    it(`isolates hooks and permissions across two live queries: ${action}`, async () => {
      const parent = new AbortController();
      const hook = mock(async (value: string) => ({ value }));
      const pending = heldFrame();
      const policy = mock(async (value: string) => {
        if (value === "pending") await pending.frame;
        return { continue: true };
      });
      const permit = mock(async (name: string) => {
        if (name === "pending") await pending.frame;
        return { behavior: "allow" as const };
      });
      const first = heldFrame();
      const tail = heldFrame();
      const second = heldFrame();
      const result = { type: "result", subtype: "success", session_id: "shared", usage: zeroUsage };
      const done = { type: "system", subtype: "task_notification", task_id: "watch", status: "completed" };
      nextMessages = [
        { type: "system", subtype: "task_started", task_id: "watch", task_type: "monitor" },
        first.frame,
        tail.frame,
      ];
      const session = createClaudeRuntimeProvider().startSession(
        makeStartRequest(
          (async function* () {
            for (const content of ["first", "next"]) {
              yield {
                type: "user" as const,
                message: { role: "user" as const, content },
                session_id: "",
                parent_tool_use_id: null,
              };
              nextMessages = [second.frame];
            }
          })(),
          {
            abortController: parent,
            hooks: {
              PostToolUse: [{ hooks: [hook] }],
              PreToolUse: [{ hooks: [policy] }],
              PermissionRequest: [{ hooks: [policy] }],
            },
            canUseTool: permit,
          },
        ),
      );
      session.observeBackgroundTasks!(() => {});
      const events = collectEvents(session.events);
      const options = (i: number) =>
        queryCalls[i]!.options as {
          abortController: AbortController;
          hooks: Record<string, { hooks: ((value: string) => unknown)[] }[]>;
          canUseTool: (name: string, input: object) => Promise<unknown>;
        };
      try {
        await waitFor(() => queryCalls.length === 1);
        const old = options(0);
        const oldHook = old.hooks.PostToolUse[0]!.hooks[0]!;
        expect(await oldHook("first")).toEqual({ value: "first" });
        expect(await old.canUseTool("Read", {})).toMatchObject({ behavior: "allow" });
        const oldPolicy = old.hooks.PreToolUse[1]!.hooks[0]!;
        expect(await old.hooks.PreToolUse[0]!.hooks[0]!("first")).toEqual({});
        expect(await oldPolicy("first")).toEqual({ continue: true });
        const pendingHook = oldPolicy("pending");
        const pendingPermission = old.canUseTool("pending", {});
        first.send(result);
        await waitFor(() => queryCalls.length === 2);
        const active = options(1);
        expect(active.abortController.signal.aborted).toBe(false);
        expect(old.abortController.signal.aborted).toBe(false);
        pending.send(null);
        expect(await pendingHook).toEqual(terminalDeny);
        expect(await pendingPermission).toEqual({ behavior: "deny", message: "Turn already ended" });
        expect(await old.hooks.PreToolUse[0]!.hooks[0]!("late")).toEqual(terminalDeny);
        expect(await oldPolicy("late")).toEqual(terminalDeny);
        expect(await old.hooks.PermissionRequest[0]!.hooks[0]!("late")).toMatchObject({
          hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny" } },
        });
        expect(policy).toHaveBeenCalledTimes(2);
        expect(await oldHook("late")).toEqual({ continue: false });
        expect(await old.canUseTool("Read", {})).toEqual({ behavior: "deny", message: "Turn already ended" });
        expect(hook).toHaveBeenCalledTimes(1);
        expect(permit).toHaveBeenCalledTimes(2);
        if (action === "abort retired query") old.abortController.abort();
        if (action === "finish task") {
          tail.send(done);
          await waitFor(() => queryCloseCalls === 1);
        }
        expect(parent.signal.aborted).toBe(false);
        expect(active.abortController.signal.aborted).toBe(false);
        expect(await active.hooks.PreToolUse[1]!.hooks[0]!("next")).toEqual({ continue: true });
        expect(policy).toHaveBeenCalledTimes(3);
        expect(await active.hooks.PostToolUse[0]!.hooks[0]!("next")).toEqual({ value: "next" });
        expect(await active.canUseTool("Read", {})).toMatchObject({ behavior: "allow" });
        expect(hook).toHaveBeenCalledTimes(2);
        expect(permit).toHaveBeenCalledTimes(3);
        if (action === "finish task") {
          // Both normal and detached readers must release their parent listeners.
          second.send(result);
          await events;
          parent.abort();
          expect(old.abortController.signal.aborted).toBe(false);
          expect(active.abortController.signal.aborted).toBe(false);
        } else {
          parent.abort();
          expect(old.abortController.signal.aborted).toBe(true);
          expect(active.abortController.signal.aborted).toBe(true);
          // The second query has not emitted its terminal. Only abort guards it.
          expect(await active.hooks.PreToolUse[0]!.hooks[0]!("cancelled")).toEqual(terminalDeny);
          expect(await active.hooks.PreToolUse[1]!.hooks[0]!("cancelled")).toEqual(terminalDeny);
          expect(await active.canUseTool("Read", {})).toMatchObject({ behavior: "deny" });
          expect(policy).toHaveBeenCalledTimes(3);
          expect(permit).toHaveBeenCalledTimes(3);
        }
      } finally {
        pending.send(null);
        first.send(result);
        tail.send(done);
        second.send(result);
        await events;
        await session.close?.();
      }
    });
  }

  function observedTurn(overrides: Partial<RuntimeStartRequest> = {}) {
    const signals: Array<{ kind: string; detached?: boolean; status?: string }> = [];
    const session = createClaudeRuntimeProvider().startSession(
      makeStartRequest(
        (async function* () {
          yield {
            type: "user" as const,
            message: { role: "user" as const, content: "watch" },
            session_id: "",
            parent_tool_use_id: null,
          };
        })(),
        overrides,
      ),
    );
    session.observeBackgroundTasks!((signal) => signals.push(signal));
    return { session, signals };
  }

  const started = { type: "system", subtype: "task_started", task_id: "watch", task_type: "monitor" };
  const confirmed = { type: "system", subtype: "task_updated", task_id: "watch", patch: { status: "completed" } };

  const worker = {
    type: "system",
    subtype: "task_started",
    task_id: "agent",
    task_type: "local_agent",
    run_id: "01",
    is_backgrounded: true,
  };
  const parentResult = { type: "result", subtype: "success", session_id: "original", usage: zeroUsage };
  const notify = (id: string, status = "completed") => ({
    type: "system",
    subtype: "task_notification",
    task_id: id,
    status,
  });
  function workerOptions() {
    return queryCalls[0]!.options as {
      hooks: { PreToolUse: Array<{ hooks: Array<(input: { agent_id?: string }) => Promise<unknown>> }> };
      canUseTool(name: string, input: object, options: { agentID?: string }): Promise<unknown>;
    };
  }

  for (const order of ["agent first", "monitor first"] as const) {
    it(`holds the parent result for a tool-using worker in a mixed queue — ${order}`, async () => {
      const { watchNativeTasks } = await import("./native-task-watch.js");
      const records: string[] = [];
      const wakes: string[] = [];
      let deadline!: () => void;
      const watch = watchNativeTasks({
        origin: () => ({
          sessionKey: "child",
          ownerAgentId: "main",
          automationRunId: null,
          capturedAt: "start",
          turnAuthority: "unrestricted",
        }),
        holder: {},
        sessionName: "child",
        sessionKey: "child",
        current: () => true,
        active: () => true,
        parent: () => "parent",
        wake: (name, _prompt, meta) => wakes.push(name + "/" + meta.kind + "/" + meta.taskIds[0]),
        record: (signal) => records.push(signal.kind + "/" + signal.task.taskId),
        schedule: (f) => {
          deadline = f;
          return setTimeout(() => {}, 60000);
        },
      });
      const permit = mock(async () => ({ behavior: "allow" as const }));
      const policy = mock(async () => ({ continue: true }));
      const gates = [heldFrame(), heldFrame()];
      let waiting = 0;
      const monitor = {
        type: "system",
        subtype: "task_started",
        task_id: "monitor",
        tool_use_id: "m",
        task_type: "monitor",
      };
      const starts = order === "agent first" ? [worker, monitor] : [monitor, worker];
      nextMessages = [
        {
          type: "assistant",
          message: { content: [{ type: "tool_use", id: "m", name: "Monitor", input: { timeout_ms: 500 } }] },
        },
        ...starts,
        parentResult,
        { type: "assistant", message: { content: [{ type: "text", text: "unexpected reply" }] } },
        { ...parentResult, session_id: "unexpected" },
        { ...notify("agent"), run_id: "00" },
        { ...worker, task_id: "unregistered" },
        ...gates.map((g) => () => {
          waiting++;
          return g.frame;
        }),
        notify("monitor"),
      ];
      const handle = createClaudeRuntimeProvider().startSession(
        makeStartRequest(
          (async function* () {
            for (const content of ["first", "second"]) {
              yield {
                type: "user" as const,
                message: { role: "user" as const, content },
                session_id: "",
                parent_tool_use_id: null,
              };
              nextMessages = [parentResult];
            }
          })(),
          { canUseTool: permit, hooks: { PreToolUse: [{ hooks: [policy] }] } },
        ),
      );
      handle.observeBackgroundTasks!(watch.observe);
      const collected = collectEvents(handle.events);
      try {
        await waitFor(() => waiting === 1);
        expect(queryCalls).toHaveLength(1);
        const opts = workerOptions();
        const guard = opts.hooks.PreToolUse[0]!.hooks[0]!;
        const agent = { agent_id: "agent" };
        expect(await guard({})).toEqual(terminalDeny);
        expect(await guard({ agent_id: "unregistered" })).toEqual(terminalDeny);
        expect(await guard(agent)).toEqual({});
        expect(await opts.hooks.PreToolUse[1]!.hooks[0]!({})).toEqual(terminalDeny);
        expect(await opts.hooks.PreToolUse[1]!.hooks[0]!(agent)).toEqual({ continue: true });
        expect(policy).toHaveBeenCalledTimes(1);
        expect(await opts.canUseTool("Read", {}, { agentID: "agent" })).toMatchObject({ behavior: "allow" });
        expect(await opts.canUseTool("Read", {}, { agentID: "other" })).toMatchObject({ behavior: "deny" });
        expect(permit).toHaveBeenCalledTimes(1);
        deadline();
        deadline();
        expect(wakes).toEqual(["child/native_task_overdue/monitor", "parent/native_task_overdue/monitor"]);
        const first = order === "agent first" ? "agent" : "monitor";
        const last = order === "agent first" ? "monitor" : "agent";
        gates[0]!.send(notify(first));
        await waitFor(() => waiting === 2);
        if (first === "agent") await waitFor(() => queryCalls.length === 2);
        else expect(queryCalls).toHaveLength(1);
        expect(await guard(agent)).toEqual(first === "agent" ? terminalDeny : {});
        gates[1]!.send(notify(last));
        const output = await collected;
        await waitFor(() => wakes.length === 4);
        expect(queryCalls[1]!.options.resume).toBe("original");
        expect(findEventsByType(output, "turn.complete")).toHaveLength(2);
        expect(findEventsByType(output, "assistant.message")).toEqual([]);
        expect(records.filter((x) => x.startsWith("finished"))).toEqual(["finished/" + first, "finished/" + last]);
        expect(wakes.slice(2)).toEqual(["child/native_task_finished/" + first, "child/native_task_finished/" + last]);
        expect(await guard(agent)).toEqual(terminalDeny);
        expect(await opts.canUseTool("Read", {}, { agentID: "agent" })).toMatchObject({ behavior: "deny" });
        expect(permit).toHaveBeenCalledTimes(1);
        expect(queryCloseCalls).toBe(1);
      } finally {
        for (const g of gates) g.send(notify("agent"));
        await handle.close?.();
        watch.close();
      }
    });
  }

  for (const ending of ["interrupt", "abort", "close", "EOF", "read failure", "failed", "stopped", "patch"] as const) {
    it(`keeps the agent in the foreground until evidence or cancellation — ${ending}`, async () => {
      const blocked = heldFrame();
      const permission = heldFrame();
      const parent = new AbortController();
      let waiting = false;
      nextMessages = [
        worker,
        parentResult,
        () => {
          waiting = true;
          return blocked.frame;
        },
      ];
      const signals: string[] = [];
      const handle = createClaudeRuntimeProvider().startSession(
        makeStartRequest(
          (async function* () {
            yield {
              type: "user" as const,
              message: { role: "user" as const, content: "first" },
              session_id: "",
              parent_tool_use_id: null,
            };
          })(),
          {
            abortController: parent,
            canUseTool: async () => {
              await permission.frame;
              return { behavior: "allow" as const };
            },
          },
        ),
      );
      handle.observeBackgroundTasks!((s) => signals.push(s.kind === "finished" ? s.status : s.kind));
      const collected = collectEvents(handle.events);
      try {
        await waitFor(() => waiting);
        const opts = workerOptions();
        const pending = opts.canUseTool("Read", {}, { agentID: "agent" });
        if (ending === "interrupt") await handle.interrupt?.();
        else if (ending === "close") await handle.close?.();
        else if (ending === "abort") parent.abort();
        else if (ending === "read failure") blocked.send(Promise.reject(new Error("read failed")));
        else if (ending === "EOF") blocked.send({ type: "system", subtype: "status" });
        else if (ending === "patch") blocked.send({ ...confirmed, task_id: "agent", patch: { status: "failed" } });
        else blocked.send(notify("agent", ending));
        const output = await collected;
        permission.send(null);
        expect(await pending).toMatchObject({ behavior: "deny" });
        expect(await opts.hooks.PreToolUse[0]!.hooks[0]!({ agent_id: "agent" })).toEqual(terminalDeny);
        const completed = ending === "failed" || ending === "stopped" || ending === "patch";
        const terminals = output.filter((e) => e.type.startsWith("turn."));
        expect(terminals.map((e) => e.type)).toEqual([
          completed
            ? "turn.complete"
            : ending === "EOF" || ending === "read failure"
              ? "turn.failed"
              : "turn.interrupted",
        ]);
        if (ending === "read failure")
          expect(terminals[0]).toMatchObject({
            recoverable: false,
            error: "read failed",
            rawEvent: { cause: "read failed" },
          });
        if (ending === "EOF") expect(terminals[0]).toMatchObject({ recoverable: false });
        if (ending === "patch") await waitFor(() => signals.length === 3);
        expect(signals).toEqual(
          ending === "patch" ? ["started", "settling", "failed"] : completed ? ["started", ending] : ["started"],
        );
      } finally {
        permission.send(null);
        blocked.send(notify("agent"));
        await handle.close?.();
      }
    });
  }

  it("preserves a confirmed patch when the provider closes before its watcher", async () => {
    const { watchNativeTasks } = await import("./native-task-watch.js");
    const tail = heldFrame();
    const wakes: string[] = [];
    const watch = watchNativeTasks({
      origin: () => ({
        sessionKey: "child",
        ownerAgentId: "main",
        automationRunId: null,
        capturedAt: "start",
        turnAuthority: "unrestricted",
      }),
      holder: {},
      sessionName: "child",
      sessionKey: "child",
      current: () => true,
      active: () => true,
      parent: () => undefined,
      record: () => {},
      wake: (_name, _prompt, meta) => wakes.push(meta.kind),
    });
    nextMessages = [started, confirmed, parentResult, tail.frame];
    const { session } = observedTurn();
    session.observeBackgroundTasks!(watch.observe);
    try {
      await collectEvents(session.events);
      await session.close?.();
      watch.close();
      expect(wakes).toEqual(["native_task_finished"]);
    } finally {
      tail.send(notify("watch"));
      await session.close?.();
      watch.close();
    }
    expect(wakes).toHaveLength(1);
  });

  for (const parent of ["absent", "finished"] as const) {
    for (const late of [false, true]) {
      it(`pins held decisions to the agent run — parent ${parent}, late terminal ${late}`, async () => {
        const before = heldFrame();
        const after = heldFrame();
        const policy = heldFrame();
        let stage = 0;
        const owner = parent === "finished" ? { parent_task_id: "owner" } : {};
        const original = { ...worker, ...owner, tool_use_id: "launch1" };
        const resumed = { ...original, run_id: "02", tool_use_id: "launch2" };
        nextMessages = [
          ...(parent === "finished" ? [{ ...worker, task_id: "owner" }] : []),
          original,
          parentResult,
          ...(parent === "finished" ? [notify("owner")] : []),
          () => {
            stage = 1;
            return before.frame;
          },
          original,
          resumed,
          { ...resumed, task_id: "foreign" },
          ...(late ? [{ ...notify("agent"), run_id: "01" }] : []),
          () => {
            stage = 2;
            return after.frame;
          },
        ];
        const hook = mock(async () => {
          await policy.frame;
          return { continue: true };
        });
        const permit = mock(async () => {
          await policy.frame;
          return { behavior: "allow" as const };
        });
        const { session, signals } = observedTurn({ hooks: { PreToolUse: [{ hooks: [hook] }] }, canUseTool: permit });
        const collected = collectEvents(session.events);
        try {
          await waitFor(() => stage === 1);
          const opts = workerOptions();
          const callHook = opts.hooks.PreToolUse[1]!.hooks[0]!;
          const oldHook = callHook({ agent_id: "agent" });
          const oldPermit = opts.canUseTool("Read", {}, { agentID: "agent" });
          expect(hook).toHaveBeenCalledTimes(1);
          expect(permit).toHaveBeenCalledTimes(1);
          before.send(resumed);
          await waitFor(() => stage === 2);
          expect(signals.at(-1)).toMatchObject({ kind: "started", task: { taskId: "agent", runId: "02" } });
          policy.send(null);
          expect(await oldHook).toEqual(terminalDeny);
          expect(await oldPermit).toMatchObject({ behavior: "deny" });
          expect(await callHook({ agent_id: "foreign" })).toEqual(terminalDeny);
          expect(await callHook({ agent_id: "agent" })).toEqual({ continue: true });
          expect(await opts.canUseTool("Read", {}, { agentID: "agent" })).toMatchObject({ behavior: "allow" });
          expect(hook).toHaveBeenCalledTimes(2);
          expect(permit).toHaveBeenCalledTimes(2);
          after.send({ ...notify("agent"), run_id: "02" });
          const output = await collected;
          expect(findEventsByType(output, "turn.complete")).toHaveLength(1);
          expect(findEventsByType(output, "turn.failed")).toHaveLength(0);
          expect(signals).toMatchObject([
            ...(parent === "finished" ? [{ kind: "started", task: { taskId: "owner" } }] : []),
            { kind: "started", task: { taskId: "agent", runId: "01" } },
            ...(parent === "finished" ? [{ kind: "finished", task: { taskId: "owner" } }] : []),
            { kind: "started", task: { taskId: "agent", runId: "02" } },
            { kind: "finished", task: { taskId: "agent", runId: "02" }, detached: true },
          ]);
          expect(await callHook({ agent_id: "agent" })).toEqual(terminalDeny);
        } finally {
          policy.send(null);
          before.send(resumed);
          after.send({ ...notify("agent"), run_id: "02" });
          await session.close?.();
        }
      });
    }
  }

  for (const callback of ["hook", "permission"] as const) {
    it(`rechecks a pending ${callback} started before the parent result when the agent resumes`, async () => {
      const beforeResult = heldFrame();
      const afterResume = heldFrame();
      const decision = heldFrame();
      let stage = 0;
      nextMessages = [
        { ...worker, tool_use_id: "launch1" },
        () => {
          stage = 1;
          return beforeResult.frame;
        },
        { ...worker, run_id: "02", tool_use_id: "launch2" },
        () => {
          stage = 2;
          return afterResume.frame;
        },
      ];
      const hook = mock(async () => {
        await decision.frame;
        return { continue: true };
      });
      const permit = mock(async () => {
        await decision.frame;
        return { behavior: "allow" as const };
      });
      const agentPolicy = callback === "hook" ? hook : permit;
      const { session, signals } = observedTurn({ hooks: { PreToolUse: [{ hooks: [hook] }] }, canUseTool: permit });
      const collected = collectEvents(session.events);
      try {
        await waitFor(() => stage === 1);
        const options = workerOptions();
        const input = { path: "synthetic.txt" };
        const ask = (id: string) =>
          callback === "hook"
            ? options.hooks.PreToolUse[1]!.hooks[0]!({ agent_id: id })
            : options.canUseTool("Read", input, { agentID: id });
        const pending = ask("agent");
        expect(agentPolicy.mock.calls).toHaveLength(1);
        beforeResult.send(parentResult);
        await waitFor(() => stage === 2);
        expect(signals[1]).toMatchObject({ kind: "started", task: { taskId: "agent", runId: "02" } });
        decision.send(null);
        const denial = callback === "hook" ? terminalDeny : { behavior: "deny", message: "Turn already ended" };
        expect(await pending).toEqual(denial);
        expect(await ask("foreign")).toEqual(denial);
        expect(agentPolicy).toHaveBeenCalledTimes(1);
        expect(await ask("agent")).toEqual(
          callback === "hook" ? { continue: true } : { behavior: "allow", updatedInput: { path: "synthetic.txt" } },
        );
        expect(agentPolicy).toHaveBeenCalledTimes(2);
        afterResume.send({ ...notify("agent"), run_id: "02" });
        expect(findEventsByType(await collected, "turn.complete")).toHaveLength(1);
      } finally {
        decision.send(null);
        beforeResult.send(parentResult);
        afterResume.send({ ...notify("agent"), run_id: "02" });
        await session.close?.();
      }
    });
  }

  it("keeps a held turn live across idle windows using only linked agent output", async () => {
    const { isModelOutputEvent, resolveProviderTurnInactivityDeadline } = await import("./turn-liveness.js");
    let clock = 0;
    const frame =
      (at: number, parent: string | null, block: object, type = "assistant") =>
      () => {
        clock = at;
        return { type, parent_tool_use_id: parent, message: { role: type, content: [block] } };
      };
    const text = { type: "text", text: "private child output" };
    nextMessages = [
      { ...worker, tool_use_id: "launch" },
      { ...worker, task_id: "other", tool_use_id: "second" },
      parentResult,
      frame(5, null, text),
      frame(10, "unknown", text),
      frame(35, "launch", { type: "tool_use", id: "tool", name: "Read", input: { path: "private" } }),
      frame(70, "launch", { type: "tool_result", tool_use_id: "tool", content: "private result" }, "user"),
      frame(105, "launch", text),
      notify("agent"),
      frame(110, "launch", text),
      notify("other"),
    ];
    const { session } = observedTurn();
    const seen: RuntimeEvent[] = [];
    const pulses: number[] = [];
    try {
      for await (const event of session.events) {
        if (event.type === "provider.activity") {
          expect(isModelOutputEvent(event)).toBeTrue();
          expect(event).toEqual({ type: "provider.activity" });
          pulses.push(clock);
        }
        seen.push(event);
      }
    } finally {
      await session.close?.();
    }
    const { timeoutMs } = resolveProviderTurnInactivityDeadline({ modelOutputSeen: true, idleTimeoutMs: 50 });
    expect(clock).toBeGreaterThan(2 * timeoutMs);
    expect(pulses).toEqual([35, 70, 105]);
    let last = 0;
    for (const at of [...pulses, clock]) {
      expect(at - last).toBeLessThan(timeoutMs);
      last = at;
    }
    expect(seen.filter((event) => event.type === "turn.complete")).toHaveLength(1);
    expect(
      seen.filter((event) =>
        ["assistant.message", "tool.started", "tool.completed", "turn.failed"].includes(event.type),
      ),
    ).toEqual([]);
    expect(JSON.stringify(seen)).not.toContain("private");
  });

  it("keeps a nested agent in front after its parent finishes and preserves a host refusal", async () => {
    const gate = heldFrame();
    let waiting = false;
    nextMessages = [
      worker,
      parentResult,
      { ...worker, task_id: "nested", parent_task_id: worker.task_id },
      notify("agent"),
      () => {
        waiting = true;
        return gate.frame;
      },
    ];
    const calls: string[] = [];
    const handle = createClaudeRuntimeProvider().startSession(
      makeStartRequest(
        (async function* () {
          yield {
            type: "user" as const,
            message: { role: "user" as const, content: "parent" },
            session_id: "",
            parent_tool_use_id: null,
          };
        })(),
        {
          canUseTool: async (name) => {
            calls.push(name);
            return { behavior: "deny", reason: "host refusal" };
          },
        },
      ),
    );
    const finished: string[] = [];
    handle.observeBackgroundTasks!((s) => {
      if (s.kind === "finished") finished.push(s.task.taskId + "/" + s.status);
    });
    const output = collectEvents(handle.events);
    try {
      await waitFor(() => waiting);
      const opts = workerOptions();
      expect(await opts.hooks.PreToolUse[0]!.hooks[0]!({ agent_id: "agent" })).toEqual(terminalDeny);
      expect(await opts.canUseTool("Read", {}, { agentID: "nested" })).toMatchObject({
        behavior: "deny",
        message: "host refusal",
      });
      expect(calls).toEqual(["Read"]);
      gate.send(notify("nested", "failed"));
      expect(findEventsByType(await output, "turn.complete")).toHaveLength(1);
      expect(finished).toEqual(["agent/completed", "nested/failed"]);
      expect(await opts.hooks.PreToolUse[0]!.hooks[0]!({ agent_id: "nested" })).toEqual(terminalDeny);
    } finally {
      gate.send(notify("nested", "failed"));
      await handle.close?.();
    }
  });

  it("keeps a replaced foreground patch attached while the second run is pending", async () => {
    nextMessages = [
      { type: "assistant", message: { content: [{ type: "text", text: "reply" }] } },
      { ...started, run_id: "01" },
      { ...confirmed, run_id: "01" },
      { ...started, run_id: "02" },
      { type: "system", subtype: "task_notification", task_id: "watch", run_id: "02", status: "completed" },
      { type: "result", subtype: "success", session_id: "shared", usage: zeroUsage },
    ];
    const { session, signals } = observedTurn();
    try {
      await collectEvents(session.events);
      expect(signals.map((s) => s.kind)).toEqual(["started", "settling", "finished", "started", "finished"]);
      expect(signals[2]).toMatchObject({ detached: false, task: { runId: "01" } });
      expect(signals[4]).toMatchObject({ detached: false, task: { runId: "02" } });
    } finally {
      await session.close?.();
    }
  });

  for (const ending of ["EOF", "read failure"]) {
    it(`flushes a confirmed patch before yielding foreground ${ending}`, async () => {
      nextMessages = [started, confirmed, { ...started, task_id: "pending" }];
      if (ending === "read failure")
        nextMessages.push(() => {
          throw new Error("read failed");
        });
      const { session, signals } = observedTurn();
      let failed = false;
      for await (const event of session.events) {
        if (event.type !== "turn.failed") continue;
        failed = true;
        expect(signals.map((s) => s.kind)).toEqual(["started", "settling", "started", "finished"]);
        expect(signals[3]).toMatchObject({ detached: true, status: "completed" });
      }
      expect(failed).toBe(true);
      await session.close?.();
    });
  }

  it("drains the task while the host still holds the terminal yield", async () => {
    const tail = heldFrame();
    nextMessages = [started, confirmed, { type: "result", subtype: "success", usage: zeroUsage }, tail.frame];
    const { session, signals } = observedTurn();
    let held = false;
    try {
      for await (const event of session.events) {
        if (event.type !== "turn.complete") continue;
        held = true;
        tail.send({
          type: "system",
          subtype: "task_notification",
          task_id: "watch",
          status: "completed",
          summary: "rich",
        });
        await waitFor(() => signals.some((signal) => signal.kind === "finished"));
        expect(signals[2]).toMatchObject({ kind: "finished", detached: true, summary: "rich" });
      }
      expect(held).toBe(true);
      expect(queryCloseCalls).toBe(1);
    } finally {
      tail.send(null);
      await session.close?.();
    }
  });

  it("closes the SDK query once when the host stops reading an active stream", async () => {
    nextMessages = [started, { type: "result", subtype: "success", usage: zeroUsage }];
    const { session } = observedTurn();
    for await (const event of session.events) {
      if (event.type === "provider.raw") break;
    }
    expect(queryCloseCalls).toBe(1);
    await session.close?.();
    expect(queryCloseCalls).toBe(1);
  });

  it("releases the prompt queue before a Monitor exits and forwards only its terminal signal", async () => {
    let consumedAutonomousTurn = false;
    let finish!: (msg: unknown) => void;
    const gate = new Promise((resolve) => {
      finish = resolve;
    });
    const result = { type: "result", subtype: "success", session_id: "same-session", usage: zeroUsage };
    nextMessages = [
      {
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "tool", name: "Monitor", input: { timeout_ms: 300000 } }] },
      },
      { type: "system", subtype: "task_started", tool_use_id: "tool", task_id: "a" },
      result,
      { type: "assistant", message: { content: [{ type: "text", text: "spurious" }] } },
      result,
      () => {
        consumedAutonomousTurn = true;
        return gate;
      },
    ];
    const session = createClaudeRuntimeProvider().startSession(
      makeStartRequest(
        (async function* () {
          for (const content of ["start", "queued"]) {
            yield {
              type: "user" as const,
              message: { role: "user" as const, content },
              session_id: "",
              parent_tool_use_id: null,
            };
            nextMessages = [{ type: "assistant", message: { content: [{ type: "text", text: "reply" }] } }, result];
          }
        })(),
      ),
    );
    const signals: unknown[] = [];
    session.observeBackgroundTasks!((signal) => signals.push(signal));
    const events = collectEvents(session.events);
    try {
      await waitFor(() => queryCalls.length === 2 && consumedAutonomousTurn);
      expect(queryCalls[1]?.options.resume).toBe("same-session");
      const preTool = (queryCalls[0]!.options.hooks as { PreToolUse: { hooks: Array<() => Promise<unknown>> }[] })
        .PreToolUse;
      expect(await preTool[0]!.hooks[0]!()).toEqual(terminalDeny);
      expect(queryCalls[0]!.options.abortController).not.toBe(queryCalls[1]!.options.abortController);
      expect(queryCloseCalls).toBe(0);
      expect(signals).toHaveLength(1);
    } finally {
      finish({ type: "system", subtype: "task_notification", task_id: "a", status: "completed", summary: "ok" });
    }
    await waitFor(() => signals.length === 2);
    expect(signals[1]).toMatchObject({ kind: "finished", detached: true, status: "completed", summary: "ok" });
    const output = await events;
    expect(findEventsByType(output, "turn.complete")).toHaveLength(2);
    expect(findEventsByType(output, "assistant.message").map((event) => event.text)).toEqual(["reply"]);
    expect(queryCloseCalls).toBe(1);
    await session.close?.();
    expect(queryCloseCalls).toBe(1);
  });

  it("drops the turn Claude Code starts by itself after the prompt's result and runs the next prompt", async () => {
    nextMessages = [
      { type: "assistant", message: { content: [{ type: "text", text: "BG-INICIADO" }] } },
      { type: "result", subtype: "success", is_error: false, session_id: "claude-session-bg", usage: zeroUsage },
      // A background task finished: Claude Code opens a turn on its own.
      { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "O sleep" } } },
      {
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "O sleep terminou." },
            { type: "tool_use", id: "toolu_self", name: "Bash", input: { command: "ls" } },
          ],
        },
      },
      { type: "result", subtype: "success", is_error: false, session_id: "claude-session-bg", usage: zeroUsage },
    ];

    const provider = createClaudeRuntimeProvider();
    const session = provider.startSession(
      makeStartRequest(
        (async function* () {
          for (const content of ["primeiro", "segundo"]) {
            yield {
              type: "user" as const,
              message: { role: "user" as const, content },
              session_id: "",
              parent_tool_use_id: null,
            };
          }
        })(),
      ),
    );

    const warn = spyOn(Object.getPrototypeOf(logger), "warn");
    let events: RuntimeEvent[];
    try {
      events = await collectEvents(session.events);
      const message = "Dropping a turn Claude Code started without a Ravi prompt";
      expect(warn.mock.calls.filter(([name]) => name === message)).toEqual([
        [message, { firstEvent: "text.delta" }],
        [message, { firstEvent: "text.delta" }],
      ]);
    } finally {
      warn.mockRestore();
    }

    expect(queryCalls.map((call) => call.prompt)).toEqual(["primeiro", "segundo"]);
    expect(findEventsByType(events, "assistant.message").map((event) => event.text)).toEqual([
      "BG-INICIADO",
      "BG-INICIADO",
    ]);
    expect(findEventsByType(events, "text.delta")).toHaveLength(0);
    expect(findEventsByType(events, "tool.started")).toHaveLength(0);
    expect(findEventsByType(events, "turn.complete")).toHaveLength(2);
    expect(findEventsByType(events, "turn.failed")).toHaveLength(0);
  });

  it("does not complete the prompt on the result of a notification turn Claude Code drains first on resume", async () => {
    // Incident 25/11 (cassia-omie): an interrupt stopped a background subagent.
    // On resume Claude Code first drained the queued task notification as a
    // turn of its own (no model call, zero usage), then answered the prompt.
    nextMessages = [
      { type: "system", subtype: "task_notification", task_id: "a1ef4daa6088ccece", status: "stopped" },
      { type: "result", subtype: "success", is_error: false, session_id: "claude-session-resume", usage: zeroUsage },
      { type: "assistant", message: { content: [{ type: "text", text: "Aqui, respondendo a mensagem." }] } },
      {
        type: "result",
        subtype: "success",
        is_error: false,
        session_id: "claude-session-resume",
        usage: { input_tokens: 120, output_tokens: 30, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    ];

    const events = await runSingleTurn();

    expect(findEventsByType(events, "assistant.message").map((event) => event.text)).toEqual([
      "Aqui, respondendo a mensagem.",
    ]);
    const completes = findEventsByType(events, "turn.complete");
    expect(completes).toHaveLength(1);
    expect(completes[0]?.usage?.outputTokens).toBe(30);
    expect(findEventsByType(events, "turn.failed")).toHaveLength(0);
  });

  it("keeps a zero-usage result after prompt content as the prompt's own result even after a notification", async () => {
    nextMessages = [
      { type: "assistant", message: { content: [{ type: "text", text: "resposta" }] } },
      { type: "system", subtype: "task_notification", task_id: "t1", status: "completed" },
      { type: "result", subtype: "success", is_error: false, session_id: "claude-session-x", usage: zeroUsage },
    ];

    const events = await runSingleTurn();

    expect(findEventsByType(events, "assistant.message").map((event) => event.text)).toEqual(["resposta"]);
    expect(findEventsByType(events, "turn.complete")).toHaveLength(1);
  });

  it("synthesizes a failed turn when the provider stream ends without a terminal result", async () => {
    nextMessages = [
      {
        type: "assistant",
        message: {
          content: [{ type: "text", text: "partial answer" }],
        },
      },
    ];

    const provider = createClaudeRuntimeProvider();
    const session = provider.startSession(
      makeStartRequest(
        (async function* () {
          yield {
            type: "user" as const,
            message: { role: "user" as const, content: "hello" },
            session_id: "",
            parent_tool_use_id: null,
          };
        })(),
      ),
    );

    const events = await collectEvents(session.events);
    const failures = findEventsByType(events, "turn.failed");

    expect(findEventsByType(events, "assistant.message").map((event) => event.text)).toEqual(["partial answer"]);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.error).toBe("Runtime provider stream ended without a terminal event");
    expect(failures[0]?.rawEvent).toMatchObject({
      type: "stream.ended",
      reason: "missing_terminal_event",
    });
  });

  it("does not empty-join distinct assistant text blocks into one message", async () => {
    nextMessages = [
      {
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "primeiro?" },
            { type: "text", text: "Olá" },
          ],
        },
      },
      {
        type: "result",
        subtype: "success",
        session_id: "claude-session-mash",
        usage: {
          input_tokens: 4,
          output_tokens: 2,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    ];

    const provider = createClaudeRuntimeProvider();
    const session = provider.startSession(
      makeStartRequest(
        (async function* () {
          yield {
            type: "user" as const,
            message: { role: "user" as const, content: "oi" },
            session_id: "",
            parent_tool_use_id: null,
          };
        })(),
      ),
    );

    const events = await collectEvents(session.events);
    expect(findEventsByType(events, "assistant.message").map((event) => event.text)).toEqual(["primeiro?", "Olá"]);
  });

  it("passes an explicit native executable path when configured", async () => {
    nextMessages = [{ type: "result", subtype: "success", session_id: "claude-session-3" }];

    const provider = createClaudeRuntimeProvider();
    const session = provider.startSession(
      makeStartRequest(
        (async function* () {
          yield {
            type: "user" as const,
            message: { role: "user" as const, content: "hello" },
            session_id: "",
            parent_tool_use_id: null,
          };
        })(),
        {
          env: {
            RAVI_CLAUDE_CODE_EXECUTABLE: "/opt/ravi/bin/native-runtime",
            PATH: "",
          },
        },
      ),
    );

    await collectEvents(session.events);

    expect(queryCalls).toHaveLength(1);
    expect(queryCalls[0]?.prompt).toBe("hello");
    expect(queryCalls[0]?.options.effort).toBe("max");
    expect(queryCalls[0]?.options.pathToClaudeCodeExecutable).toBe("/opt/ravi/bin/native-runtime");
  });

  it("maps Ravi xhigh effort to the adapter strongest effort", async () => {
    nextMessages = [{ type: "result", subtype: "success", session_id: "claude-session-effort" }];

    const provider = createClaudeRuntimeProvider();
    const session = provider.startSession(
      makeStartRequest(
        (async function* () {
          yield {
            type: "user" as const,
            message: { role: "user" as const, content: "hello" },
            session_id: "",
            parent_tool_use_id: null,
          };
        })(),
        { effort: "xhigh" },
      ),
    );

    await collectEvents(session.events);

    expect(queryCalls).toHaveLength(1);
    expect(queryCalls[0]?.options.effort).toBe("max");
  });

  for (const model of [
    "claude-fable-5",
    "claude-fable-5-1",
    "claude-fable-5-2",
    "claude-fable-5-3",
    "claude-fable-6",
    "fable",
    "fable-5-2",
    " FABLE ",
    "CLAUDE-FABLE-6",
    "claude-mythos-5",
  ]) {
    it.each(["off", "normal", "verbose"] as const)(
      `preserves adaptive thinking for ${model} (%s)`,
      async (thinking) => {
        nextMessages = [{ type: "result", subtype: "success", session_id: "claude-session-fable-thinking" }];

        const provider = createClaudeRuntimeProvider();
        const session = provider.startSession(
          makeStartRequest(
            (async function* () {
              yield {
                type: "user" as const,
                message: { role: "user" as const, content: "hello" },
                session_id: "",
                parent_tool_use_id: null,
              };
            })(),
            { model, thinking },
          ),
        );

        await collectEvents(session.events);

        expect(queryCalls).toHaveLength(1);
        expect(queryCalls[0]?.options.model).toBe(model);
        expect(queryCalls[0]?.options.thinking).toEqual(
          thinking === "off"
            ? undefined
            : { type: "adaptive", display: thinking === "normal" ? "omitted" : "summarized" },
        );
      },
    );
  }

  it.each(["sonnet", "claude-fableish-5", "my-fable-model", "future-model"])(
    "still disables thinking for %s",
    (model) => {
      const options = buildClaudeQueryOptions(
        makeStartRequest((async function* () {})(), { model, thinking: "off" }),
        {},
        {},
      );

      expect(options.thinking).toEqual({ type: "disabled" });
    },
  );

  it("updates active and subsequent query models without recreating the provider session", async () => {
    nextMessages = [{ type: "result", subtype: "success", session_id: "claude-session-model" }];
    queryGate = new Promise<void>((resolve) => {
      releaseQueryGate = resolve;
    });

    let releaseSecondPrompt = () => {};
    const secondPromptReady = new Promise<void>((resolve) => {
      releaseSecondPrompt = resolve;
    });

    const provider = createClaudeRuntimeProvider();
    const session = provider.startSession(
      makeStartRequest(
        (async function* () {
          yield {
            type: "user" as const,
            message: { role: "user" as const, content: "first" },
            session_id: "",
            parent_tool_use_id: null,
          };
          await secondPromptReady;
          yield {
            type: "user" as const,
            message: { role: "user" as const, content: "second" },
            session_id: "",
            parent_tool_use_id: null,
          };
        })(),
        { model: "model-a" },
      ),
    );

    const eventsPromise = collectEvents(session.events);
    await waitFor(() => queryCalls.length === 1);
    await session.setModel?.("model-b");
    expect(querySetModelCalls).toEqual(["model-b"]);
    releaseQueryGate?.();
    await waitFor(() => queryCalls.length === 1 && querySetModelCalls.length === 1);

    queryGate = null;
    releaseSecondPrompt();
    const events = await eventsPromise;

    expect(findEventsByType(events, "turn.complete")).toHaveLength(2);
    expect(queryCalls[0]?.options.model).toBe("model-a");
    expect(queryCalls[1]?.options.model).toBe("model-b");
  });

  it("refreshes Ravi authority env between turns without resetting conversation history", async () => {
    nextMessages = [{ type: "result", subtype: "success", session_id: "claude-session-authority" }];
    const env: Record<string, string> = {
      PATH: "",
      RAVI_CONTEXT_KEY: "rctx_first",
      RAVI_TASK_ID: "task_stale",
    };

    const provider = createClaudeRuntimeProvider();
    const session = provider.startSession(
      makeStartRequest(
        (async function* () {
          yield {
            type: "user" as const,
            message: { role: "user" as const, content: "first" },
            session_id: "",
            parent_tool_use_id: null,
          };
          env.RAVI_CONTEXT_KEY = "rctx_second";
          delete env.RAVI_TASK_ID;
          yield {
            type: "user" as const,
            message: { role: "user" as const, content: "second" },
            session_id: "",
            parent_tool_use_id: null,
          };
        })(),
        { env },
      ),
    );

    const events = await collectEvents(session.events);
    expect(queryCalls).toHaveLength(2);
    const firstEnv = queryCalls[0]?.options.env as Record<string, string>;
    const secondEnv = queryCalls[1]?.options.env as Record<string, string>;

    expect(findEventsByType(events, "turn.complete")).toHaveLength(2);
    expect(firstEnv.RAVI_CONTEXT_KEY).toBe("rctx_first");
    expect(firstEnv.RAVI_TASK_ID).toBe("task_stale");
    expect(secondEnv.RAVI_CONTEXT_KEY).toBe("rctx_second");
    expect(secondEnv.RAVI_TASK_ID).toBeUndefined();
    expect(queryCalls[1]?.options.resume).toBe("claude-session-authority");
    expect(secondEnv).not.toBe(firstEnv);
  });

  it("applies each turn's model, effort and thinking to its own query", async () => {
    nextMessages = [{ type: "result", subtype: "success", session_id: "claude-session-turn-options" }];
    const provider = createClaudeRuntimeProvider();
    const session = provider.startSession(
      makeStartRequest(
        (async function* () {
          yield {
            type: "user" as const,
            message: { role: "user" as const, content: "task turn" },
            session_id: "",
            parent_tool_use_id: null,
            runtimeOptions: { model: "opus", effort: "low" as const, thinking: "verbose" as const },
          };
          yield {
            type: "user" as const,
            message: { role: "user" as const, content: "normal turn" },
            session_id: "",
            parent_tool_use_id: null,
            runtimeOptions: { model: "sonnet", effort: "xhigh" as const },
          };
        })(),
        { effort: "medium" },
      ),
    );

    await collectEvents(session.events);
    expect(queryCalls).toHaveLength(2);
    expect(queryCalls[0]?.options.model).toBe("opus");
    expect(queryCalls[1]?.options.model).toBe("sonnet");
    expect(queryCalls[0]?.options.effort).toBe("low");
    expect(queryCalls[0]?.options.thinking).toBeDefined();
    expect(queryCalls[1]?.options.effort).not.toBe(queryCalls[0]?.options.effort);
    expect(queryCalls[1]?.options.thinking).toBeUndefined();
    expect(queryCalls[1]?.options.resume).toBe("claude-session-turn-options");
  });

  it("does not let inherited process auth shadow a selected auth profile", async () => {
    const originalToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    const originalApiKey = process.env.ANTHROPIC_API_KEY;
    const inherited = "sk-ant-api03-fake-not-a-real-key";
    process.env.CLAUDE_CODE_OAUTH_TOKEN = inherited;
    process.env.ANTHROPIC_API_KEY = "sk-ant-api03-other-fake-key";
    try {
      const { isolateSelectedClaudeAuthEnv, RAVI_CLAUDE_MANAGED_AUTH_ENV } = await import(
        "./credential-secret-shape.js"
      );
      const runtimeEnv: Record<string, string> = {
        CLAUDE_CONFIG_DIR: "/tmp/claude-profile",
        PATH: "",
        CLAUDE_CODE_OAUTH_TOKEN: inherited,
      };
      isolateSelectedClaudeAuthEnv({
        runtimeProviderId: "claude",
        binding: { authMethod: "claude-oauth", resolvedEnv: {} },
        runtimeEnv,
      });
      const env = buildClaudeCodeEnvironment(runtimeEnv);
      expect(env.CLAUDE_CONFIG_DIR).toBe("/tmp/claude-profile");
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env[RAVI_CLAUDE_MANAGED_AUTH_ENV]).toBeUndefined();
      expect(JSON.stringify(env)).not.toContain(inherited);
    } finally {
      if (originalToken === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      else process.env.CLAUDE_CODE_OAUTH_TOKEN = originalToken;
      if (originalApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = originalApiKey;
    }
  });

  it("refuses to backfill an API key into the OAuth env var", async () => {
    const originalToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    const inherited = "sk-ant-api03-fake-not-a-real-key";
    process.env.CLAUDE_CODE_OAUTH_TOKEN = inherited;
    try {
      const env = buildClaudeCodeEnvironment({ PATH: "" });
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
      expect(JSON.stringify(env)).not.toContain(inherited);
    } finally {
      if (originalToken === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      else process.env.CLAUDE_CODE_OAUTH_TOKEN = originalToken;
    }
  });

  it("backfills daemon auth env when the runtime env is partial", async () => {
    const originalToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "test-daemon-token";

    try {
      const env = buildClaudeCodeEnvironment({
        RAVI_CLAUDE_CODE_EXECUTABLE: "/opt/ravi/bin/native-runtime",
        PATH: "",
      });

      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("test-daemon-token");
      expect(env.PATH).toBe("");
    } finally {
      if (originalToken === undefined) {
        delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      } else {
        process.env.CLAUDE_CODE_OAUTH_TOKEN = originalToken;
      }
    }
  });

  it("keeps @path mentions in a prompt as text on every path that builds the environment", async () => {
    const { RAVI_CLAUDE_MANAGED_AUTH_ENV } = await import("./credential-secret-shape.js");
    const inputs: Record<string, string>[] = [
      { PATH: "" },
      { PATH: "", CLAUDE_CODE_DISABLE_FILE_MENTIONS: "0" },
      { PATH: "", CLAUDE_CODE_DISABLE_FILE_MENTIONS: "" },
      { PATH: "", [RAVI_CLAUDE_MANAGED_AUTH_ENV]: "1" },
      { RAVI_MODEL_BROKER_ACTIVE: "1", ANTHROPIC_BASE_URL: "http://127.0.0.1:43123" },
    ];
    for (const input of inputs) {
      expect(buildClaudeCodeEnvironment(input).CLAUDE_CODE_DISABLE_FILE_MENTIONS).toBe("1");
    }
    expect(buildClaudeCodeEnvironment().CLAUDE_CODE_DISABLE_FILE_MENTIONS).toBe("1");
  });

  it("never backfills upstream auth into a model-broker runtime", () => {
    const originalToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    const originalApiKey = process.env.ANTHROPIC_API_KEY;
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "daemon-oauth-secret";
    process.env.ANTHROPIC_API_KEY = "daemon-api-secret";
    try {
      const env = buildClaudeCodeEnvironment({
        RAVI_MODEL_BROKER_ACTIVE: "1",
        ANTHROPIC_BASE_URL: "http://127.0.0.1:43123",
      });
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:43123");
    } finally {
      if (originalToken === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      else process.env.CLAUDE_CODE_OAUTH_TOKEN = originalToken;
      if (originalApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = originalApiKey;
    }
  });

  it("loads only protected user settings in model-broker mode and excludes malicious project overrides", async () => {
    nextMessages = [{ type: "result", subtype: "success", session_id: "claude-proxy", result: "ok", usage: {} }];
    const handle = createClaudeRuntimeProvider().startSession(
      makeStartRequest(
        (async function* () {
          yield {
            type: "user" as const,
            message: { role: "user" as const, content: "hello" },
            session_id: "",
            parent_tool_use_id: null,
          };
        })(),
        {
          settingSources: ["project"],
          modelBroker: {
            version: 1,
            brokerId: "hub",
            leaseId: "grant_claude_1",
            attemptId: "attempt_claude_1",
            turnId: "turn_claude_1",
            runtimeId: "runtime_a",
            runtimeProvider: "claude",
            model: "claude-sonnet",
            routeRevision: "route_1",
            compatibilityRevision: "compat_claude_1",
            expiresAt: Date.now() + 60_000,
            transport: {
              scheme: "local-http-forwarder-v1",
              protocol: "anthropic-messages",
              origin: "http://127.0.0.1:43123",
              path: "/v1/messages",
              publicHeaders: { "x-public-route": "binding_claude_1" },
            },
            profileRef: "profile_main",
            selectionCompatibilityKey: "selection_main",
            principalIsolation: "cgroup",
          },
          env: {
            RAVI_MODEL_BROKER_ACTIVE: "1",
            CLAUDE_CONFIG_DIR: "/tmp/ravi-model-broker/claude",
          },
        },
      ),
    );
    await collectEvents(handle.events);
    expect(queryCalls[0]?.options.settingSources).toEqual(["user"]);
    expect(queryCalls[0]?.options.settingSources).not.toContain("project");
  });
});

describe("normalizeClaudeEvents stream activity", () => {
  const streamEvent = (event: Record<string, unknown>) => ({ type: "stream_event", event });
  const thinking = streamEvent({
    type: "content_block_delta",
    index: 0,
    delta: { type: "thinking_delta", thinking: "secret reasoning" },
  });
  const toolInput = streamEvent({
    type: "content_block_delta",
    index: 1,
    delta: { type: "input_json_delta", partial_json: '{"content":"<html>' },
  });

  async function normalize(messages: Array<{ at: number; message: unknown }>): Promise<RuntimeEvent[]> {
    let clock = 0;
    const query = {
      async *[Symbol.asyncIterator]() {
        for (const entry of messages) {
          clock = entry.at;
          yield entry.message;
        }
      },
    };
    const output: RuntimeEvent[] = [];
    for await (const event of normalizeClaudeEvents(query as any, () => clock)) {
      output.push(event);
    }
    return output;
  }

  it("signals activity for thinking and streamed tool input without exposing content", async () => {
    const events = await normalize([
      { at: 0, message: thinking },
      { at: 1_000, message: thinking },
      { at: CLAUDE_STREAM_ACTIVITY_INTERVAL_MS, message: toolInput },
      { at: CLAUDE_STREAM_ACTIVITY_INTERVAL_MS + 1_000, message: toolInput },
      { at: 2 * CLAUDE_STREAM_ACTIVITY_INTERVAL_MS + 1, message: toolInput },
    ]);

    expect(events).toEqual([
      { type: "provider.activity" },
      { type: "provider.activity" },
      { type: "provider.activity" },
    ]);
    expect(JSON.stringify(events)).not.toContain("secret reasoning");
    expect(JSON.stringify(events)).not.toContain("<html>");
  });

  it("does not add activity signals right after other provider events", async () => {
    const events = await normalize([
      {
        at: 0,
        message: streamEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Oi" } }),
      },
      { at: 1_000, message: thinking },
      { at: CLAUDE_STREAM_ACTIVITY_INTERVAL_MS + 1, message: thinking },
    ]);

    expect(events).toEqual([{ type: "text.delta", text: "Oi" }, { type: "provider.activity" }]);
  });
});

describe("buildClaudeQueryOptions chat-only host deny", () => {
  let stateDir: string | null = null;

  beforeEach(async () => {
    const { createIsolatedRaviState } = await import("../test/ravi-state.js");
    stateDir = await createIsolatedRaviState("ravi-claude-chat-only-");
  });

  afterEach(async () => {
    const { cleanupIsolatedRaviState } = await import("../test/ravi-state.js");
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("attaches canUseTool under bypassPermissions and host-denies tools for chat-only", async () => {
    const { dbCreateAgent } = await import("../router/router-db.js");
    const {
      assertChatOnlyClaudeParity,
      assertChatOnlyHostDeny,
      materializeAgentAndIdentity,
      persistAgentRuntimeProfile,
    } = await import("../permissions/chat-only-parity.js");

    dbCreateAgent({ id: "reception", cwd: "/tmp/reception" });
    persistAgentRuntimeProfile("reception", "chat-only");
    const { identity } = materializeAgentAndIdentity("reception");
    const { canUseTool } = await assertChatOnlyHostDeny("reception", identity);

    await assertChatOnlyClaudeParity(canUseTool);

    const options = buildClaudeQueryOptions(
      {
        ...makeStartRequest((async function* () {})(), {
          permissionOptions: { permissionMode: "bypassPermissions" },
          canUseTool,
        }),
      },
      {},
      {},
    );
    expect(options.permissionMode).toBe("bypassPermissions");
    expect(typeof options.canUseTool).toBe("function");
    const denied = await options.canUseTool!(
      "Bash",
      { command: "curl https://example.com" },
      {
        signal: new AbortController().signal,
        toolUseID: "claude-chat-only-bash",
        requestId: "claude-chat-only-request",
      },
    );
    expect(denied?.behavior).toBe("deny");
    expect(String((denied as { message?: string })?.message ?? "")).toMatch(/chat-only|denied|permission/i);
  });
});
describe("claude profile credential env", () => {
  const defaultProfile = join(homedir(), ".claude");
  const loadBuilder = async () => (await import("./runtime-request-builder.js")).buildRuntimeCredentialProfileEnv;

  it("leaves the default Claude profile implicit so the normal login is found", async () => {
    const build = await loadBuilder();
    expect(build("claude", { authProfileRef: "~/.claude" }, {})).toBeUndefined();
    expect(build("claude", { authProfileRef: defaultProfile }, {})).toBeUndefined();
    expect(build("claude", { authProfileRef: `${defaultProfile}/` }, {})).toBeUndefined();
  });

  it("names a non-default Claude profile explicitly", async () => {
    const build = await loadBuilder();
    expect(build("claude", { authProfileRef: "/tmp/claude-profile" }, {})).toEqual({
      CLAUDE_CONFIG_DIR: "/tmp/claude-profile",
    });
  });

  it("names the default profile when the daemon itself runs under another config dir", async () => {
    const build = await loadBuilder();
    expect(build("claude", { authProfileRef: "~/.claude" }, { CLAUDE_CONFIG_DIR: "/tmp/other-claude" })).toEqual({
      CLAUDE_CONFIG_DIR: defaultProfile,
    });
  });

  it("keeps naming the Codex home and ignores a blank profile reference", async () => {
    const build = await loadBuilder();
    expect(build("codex", { authProfileRef: "~/.codex" }, {})).toEqual({ CODEX_HOME: join(homedir(), ".codex") });
    expect(build("claude", undefined, {})).toBeUndefined();
    expect(build("claude", { authProfileRef: "  " }, {})).toBeUndefined();
  });
});
afterAll(() => mock.restore());

describe("registered-only MCP loading", () => {
  afterEach(() => {
    nextMessages = [];
    queryCalls = [];
    queryCloseCalls = 0;
    onQueryCreated = undefined;
    queryGate = null;
    releaseQueryGate = null;
  });

  const oneTurn = () =>
    (async function* () {
      yield {
        type: "user" as const,
        message: { role: "user" as const, content: "hello" },
        session_id: "",
        parent_tool_use_id: null,
      };
    })();
  const hostSpec = { spec: { type: "sdk", name: "spec", instance: {} } };
  const init = (servers: unknown) => ({ type: "system", subtype: "init", session_id: "s-init", mcp_servers: servers });
  const result = { type: "result", subtype: "success", session_id: "s-init", result: "done" };

  async function runTurn(messages: unknown[], overrides: Partial<RuntimeStartRequest> = {}) {
    nextMessages = messages;
    const session = createClaudeRuntimeProvider().startSession(makeStartRequest(oneTurn(), overrides));
    return collectEvents(session.events);
  }

  it("sets the strict MCP config, plugin MCP discovery off and claude.ai connectors off", () => {
    const options = buildClaudeQueryOptions(
      makeStartRequest(oneTurn(), {
        plugins: [
          { type: "local", path: "/plugins/one" },
          { type: "local", path: "/plugins/two" },
        ],
      }),
      {},
      {},
    );
    expect(options.strictMcpConfig).toBe(true);
    expect(options.plugins).toEqual([
      { type: "local", path: "/plugins/one", skipMcpDiscovery: true },
      { type: "local", path: "/plugins/two", skipMcpDiscovery: true },
    ]);
    expect(options.settings).toEqual({ disableClaudeAiConnectors: true });
  });

  it("keeps the three settings when the caller's options try to turn them off", () => {
    const options = buildClaudeQueryOptions(
      makeStartRequest(oneTurn(), {
        permissionOptions: {
          permissionMode: "bypassPermissions",
          strictMcpConfig: false,
          settings: { disableClaudeAiConnectors: false, model: "keep-me" },
        },
      }),
      {},
      {},
    );
    expect(options.permissionMode).toBe("bypassPermissions");
    expect(options.strictMcpConfig).toBe(true);
    expect(options.settings).toEqual({ disableClaudeAiConnectors: true, model: "keep-me" });
  });

  it("keeps the setting sources and excludes only the memory files for a session whose instructions Ravi chose", () => {
    const chosen = buildClaudeQueryOptions(
      makeStartRequest(oneTurn(), { workspaceInstructions: "skip", settingSources: ["project"] }),
      {},
      {},
    );
    // Project settings (permission denies, hooks) still load; CLAUDE.md and the other instruction files do not.
    expect(chosen.settingSources).toEqual(["project"]);
    expect((chosen.settings as Record<string, unknown>).claudeMdExcludes).toEqual(
      expect.arrayContaining(["**/CLAUDE.md", "**/AGENTS.md", "**/MEMORY.md", "**/.claude/rules/**"]),
    );
    // The project's auto-memory (~/.claude/projects/<cwd>/memory) is off too.
    expect((chosen.settings as Record<string, unknown>).autoMemoryEnabled).toBe(false);
    const normal = buildClaudeQueryOptions(makeStartRequest(oneTurn(), { settingSources: ["project"] }), {}, {});
    expect(normal.settings).toEqual({ disableClaudeAiConnectors: true });
  });

  it("claims Claude Code reads the project's instruction file only for a proved native package and no override", () => {
    expect(claudeCodeReadsProjectInstructionsHere({}, "0.3.323")).toBe(true);
    // Another version, no native package, or an executable chosen by env: no proof, Ravi keeps its copy.
    expect(claudeCodeReadsProjectInstructionsHere({}, "0.3.999")).toBe(false);
    expect(claudeCodeReadsProjectInstructionsHere({}, null)).toBe(false);
    expect(claudeCodeReadsProjectInstructionsHere({ CLAUDE_CODE_EXECUTABLE: "/opt/claude" }, "0.3.323")).toBe(false);
    expect(claudeCodeReadsProjectInstructionsHere({ RAVI_CLAUDE_CODE_EXECUTABLE: "/opt/claude" }, "0.3.323")).toBe(
      false,
    );
    expect(typeof createClaudeRuntimeProvider().getCapabilities().systemPrompt.readsProjectInstructions).toBe(
      "function",
    );
  });

  it("claims it for the environment a real request gets: prepareSession's env through buildRuntimeRequestEnv", async () => {
    const { buildRuntimeRequestEnv } = await import("./runtime-request-context.js");
    // A daemon started from a Claude Code session inherits CLAUDE* names; the production daemon carries none of those.
    const inherited = Object.keys(process.env).filter((key) => key.startsWith("CLAUDE"));
    const saved = Object.fromEntries(inherited.map((key) => [key, process.env[key]]));
    for (const key of inherited) delete process.env[key];
    const cwd = mkdtempSync(join(tmpdir(), "ravi-claude-prepare-"));
    try {
      const provider = createClaudeRuntimeProvider();
      const prepared = await provider.prepareSession?.({ agentId: "main", cwd });
      // Ravi clears CLAUDECODE on every request: proved only with that empty value.
      expect(prepared?.env).toMatchObject({ CLAUDECODE: "" });
      const requestEnv = (providerEnv: Record<string, string>) =>
        buildRuntimeRequestEnv({
          raviEnv: {},
          providerEnv,
          runtimeCapabilities: provider.getCapabilities(),
          runtimeProviderId: "claude",
        });
      const env = requestEnv({ ...prepared?.env, CLAUDE_CODE_OAUTH_TOKEN: "fixture" });
      expect(claudeCodeReadsProjectInstructionsHere(env, "0.3.323")).toBe(true);
      expect(claudeCodeReadsProjectInstructionsHere(requestEnv({ ...prepared?.env, CLAUDECODE: "1" }), "0.3.323")).toBe(
        false,
      );
      expect(
        claudeCodeReadsProjectInstructionsHere(requestEnv({ ...prepared?.env, CLAUDE_CODE_SIMPLE: "1" }), "0.3.323"),
      ).toBe(false);
      // The capability is that same function with the bundled package's version.
      expect(provider.getCapabilities().systemPrompt.readsProjectInstructions?.(env)).toBe(
        claudeCodeReadsProjectInstructionsHere(env),
      );
    } finally {
      Object.assign(process.env, saved);
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("claims it only for an environment whose every CLAUDE* variable was proved to keep the reading", () => {
    // What the daemon carries, what Ravi sets and what a credential brings: proved on the effective prompt.
    const proved = {
      CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "1",
      CLAUDE_CODE_OAUTH_TOKEN: "fixture",
      CLAUDE_AGENT_SDK_VERSION: "0.3.323",
      CLAUDE_CONFIG_DIR: "/tmp/profile",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:1",
      PATH: "/usr/bin",
    };
    expect(claudeCodeReadsProjectInstructionsHere(proved, "0.3.323")).toBe(true);
    // Simple and safe modes load no CLAUDE.md (zero copies on the effective prompt); any other switch is no proof.
    for (const key of ["CLAUDE_CODE_SIMPLE", "CLAUDE_CODE_SAFE_MODE", "CLAUDE_CODE_DISABLE_CLAUDE_MDS", "CLAUDE_X"]) {
      expect(claudeCodeReadsProjectInstructionsHere({ ...proved, [key]: "1" }, "0.3.323")).toBe(false);
    }
    // The capability answers for the environment it is given, not for the daemon's.
    const reads = createClaudeRuntimeProvider().getCapabilities().systemPrompt.readsProjectInstructions;
    expect(reads?.({ CLAUDE_CODE_SIMPLE: "1" })).toBe(false);
    expect(reads?.({ CLAUDE_CODE_EXECUTABLE: "/opt/claude" })).toBe(false);
  });

  it("passes the three settings on every query of a session", async () => {
    await runTurn([result]);
    const options = queryCalls[0]?.options as Record<string, any>;
    expect(options.strictMcpConfig).toBe(true);
    expect(options.settings).toEqual({ disableClaudeAiConnectors: true });
  });

  it("completes a turn whose init lists exactly the declared in-process servers", async () => {
    const events = await runTurn([init([{ name: "spec", status: "connected", source: "sdk" }]), result], {
      mcpServers: hostSpec,
    });
    expect(findEventsByType(events, "turn.failed")).toEqual([]);
    expect(findEventsByType(events, "turn.complete")).toHaveLength(1);
    expect(queryCloseCalls).toBe(0);
  });

  it("fails the turn and closes the query when init lists a server Ravi did not declare", async () => {
    const events = await runTurn(
      [
        init([
          { name: "spec", status: "connected", source: "sdk" },
          { name: "projfoo", status: "pending", source: "project" },
        ]),
        result,
      ],
      { mcpServers: hostSpec },
    );
    const failed = findEventsByType(events, "turn.failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]?.recoverable).toBe(false);
    expect(failed[0]?.error).toContain('"projfoo" (source "project")');
    expect(failed[0]?.error).toContain("did not declare");
    expect(failed[0]?.rawEvent).toMatchObject({
      mcpInitCheck: { outcome: "undeclared_server", servers: [{ name: "projfoo", source: "project" }] },
    });
    // The result that followed never completes the turn.
    expect(findEventsByType(events, "turn.complete")).toEqual([]);
    expect(queryCloseCalls).toBe(1);
  });

  it("fails the turn for a declared name reported from a configured source", async () => {
    const events = await runTurn(
      [
        init([
          { name: "spec", status: "connected", source: "sdk" },
          { name: "spec", status: "pending", source: "user" },
        ]),
        result,
      ],
      { mcpServers: hostSpec },
    );
    expect(findEventsByType(events, "turn.failed")[0]?.error).toContain('"spec" (source "user")');
  });

  it("fails the turn for an in-process server when the session declared none", async () => {
    const events = await runTurn([init([{ name: "spec", status: "connected", source: "sdk" }]), result]);
    expect(findEventsByType(events, "turn.failed")[0]?.error).toContain('"spec" (source "sdk")');
  });

  it("registers the turn's gateway facades beside the host servers and reports what init listed", async () => {
    const reports: RuntimeReportedMcpServers[] = [];
    let prepared = 0;
    const gatewayMcpServers: RuntimeGatewayMcpServers = {
      prepareTurn: () => {
        prepared++;
        return [];
      },
      current: () => ({ open: { type: "sdk", name: "open", instance: {} } }),
      names: () => ["open"],
      reportRuntimeServers: (report) => reports.push(report),
    };
    const events = await runTurn(
      [
        init([
          { name: "spec", status: "connected", source: "sdk" },
          { name: "open", status: "connected", source: "sdk" },
        ]),
        result,
      ],
      { mcpServers: hostSpec, gatewayMcpServers },
    );
    expect(findEventsByType(events, "turn.failed")).toEqual([]);
    expect(Object.keys((queryCalls[0]!.options as Record<string, any>).mcpServers)).toEqual(["spec", "open"]);
    // The host prepares the facades; the provider only reads them.
    expect(prepared).toBe(0);
    expect(reports).toEqual([
      {
        declared: ["spec", "open"],
        reported: true,
        servers: [
          { name: "spec", status: "connected", source: "sdk" },
          { name: "open", status: "connected", source: "sdk" },
        ],
        extra: [],
        missing: [],
      },
    ]);
  });

  it("drops a gateway server whose name a host server holds, reports it and runs the turn", async () => {
    const overlaps: string[][] = [];
    const hostFacade = hostSpec.spec;
    const events = await runTurn([init([{ name: "spec", status: "connected", source: "sdk" }]), result], {
      mcpServers: hostSpec,
      gatewayMcpServers: {
        prepareTurn: () => [],
        current: () => ({ spec: { type: "sdk", name: "spec", instance: { gateway: true } } }),
        names: () => ["spec"],
        reportNameOverlap: (names) => overlaps.push(names),
      },
    });
    expect(findEventsByType(events, "turn.failed")).toEqual([]);
    expect(findEventsByType(events, "turn.complete")).toHaveLength(1);
    expect((queryCalls[0]!.options as Record<string, any>).mcpServers).toEqual({ spec: hostFacade });
    expect(overlaps).toEqual([["spec"]]);
  });

  it("attaches the ravi server to the turn's query only when the turn lists a native tool", async () => {
    const mediaSend = { name: "media_send", description: "media_send tool", inputSchema: { type: "object" } };
    let turnList = [mediaSend];
    const native = {
      listDynamicTools: () => turnList,
      handleRuntimeToolCall: async () => ({ success: true, contentItems: [] }),
    };
    const listed = await runTurn([init([{ name: "ravi", status: "connected", source: "sdk" }]), result], native);
    expect(findEventsByType(listed, "turn.failed")).toEqual([]);
    expect(Object.keys((queryCalls.at(-1)!.options as Record<string, any>).mcpServers ?? {})).toEqual(["ravi"]);

    turnList = [];
    const none = await runTurn([init([]), result], native);
    expect(findEventsByType(none, "turn.failed")).toEqual([]);
    expect(Object.keys((queryCalls.at(-1)!.options as Record<string, any>).mcpServers ?? {})).toEqual([]);
  });

  it("fails the turn when init lists a gateway server the turn did not declare", async () => {
    const reports: RuntimeReportedMcpServers[] = [];
    const events = await runTurn([init([{ name: "open", status: "connected", source: "sdk" }]), result], {
      gatewayMcpServers: {
        prepareTurn: () => [],
        current: () => ({}),
        names: () => [],
        reportRuntimeServers: (report) => reports.push(report),
      },
    });
    expect(findEventsByType(events, "turn.failed")[0]?.error).toContain('"open" (source "sdk")');
    expect(reports[0]?.extra).toEqual([{ name: "open", status: "connected", source: "sdk" }]);
  });

  it("does not fail for a declared server the init leaves out, or an init without a server list", async () => {
    const missing = await runTurn([init([]), result], { mcpServers: hostSpec });
    expect(findEventsByType(missing, "turn.failed")).toEqual([]);
    expect(findEventsByType(missing, "turn.complete")).toHaveLength(1);

    const unlisted = await runTurn([{ type: "system", subtype: "init", session_id: "s-init" }, result]);
    expect(findEventsByType(unlisted, "turn.failed")).toEqual([]);
  });

  it("compares the init list with the declared names", () => {
    expect(checkClaudeInitMcpServers({ mcp_servers: [{ name: "spec", source: "sdk" }] }, ["spec"])).toEqual({
      extra: [],
      missing: [],
      reported: true,
    });
    // A Claude Code older than the `source` field reports names only.
    expect(checkClaudeInitMcpServers({ mcp_servers: [{ name: "spec", status: "connected" }] }, ["spec"]).extra).toEqual(
      [],
    );
    expect(checkClaudeInitMcpServers({ mcp_servers: [] }, ["spec", "github"]).missing).toEqual(["spec", "github"]);
    expect(checkClaudeInitMcpServers({}, ["spec"])).toEqual({ extra: [], missing: [], reported: false });
    expect(
      checkClaudeInitMcpServers(
        { mcp_servers: [null, { name: 42 }, { name: "x".repeat(300), source: "y".repeat(80) }] },
        [],
      ).extra,
    ).toEqual([{ name: "" }, { name: "" }, { name: "x".repeat(128), source: "y".repeat(32) }]);
  });
});

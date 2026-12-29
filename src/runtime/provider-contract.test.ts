import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClaudeRuntimeProvider } from "./claude-provider.js";
import { createCodexRuntimeProvider } from "./codex-provider.js";
import { createGrokRuntimeProvider } from "./grok-provider.js";
import { createPiRuntimeProvider } from "./pi-provider.js";
import type { RuntimeCapabilities, RuntimeHostServices, RuntimePrepareSessionResult } from "./types.js";

const ALLOWED_START_REQUEST_KEYS = ["approveRuntimeRequest", "dynamicTools", "handleRuntimeToolCall"] as const;

const REQUIRED_CAPABILITY_KEYS: Array<keyof RuntimeCapabilities> = [
  "runtimeControl",
  "dynamicTools",
  "execution",
  "sessionState",
  "usage",
  "tools",
  "systemPrompt",
  "terminalEvents",
  "skillVisibility",
  "modelBroker",
  "supportsSessionResume",
  "supportsSessionFork",
  "supportsPartialText",
  "supportsToolHooks",
  "supportsPlugins",
  "supportsMcpServers",
  "supportsRemoteSpawn",
];

const REQUIRED_BOOLEAN_CAPABILITY_KEYS: Array<keyof RuntimeCapabilities> = [
  "supportsSessionResume",
  "supportsSessionFork",
  "supportsPartialText",
  "supportsToolHooks",
  "supportsPlugins",
  "supportsMcpServers",
  "supportsRemoteSpawn",
];

function createNoopHostServices(): RuntimeHostServices {
  return {
    authorizeCapability: async () => ({ allowed: true, inherited: false }),
    authorizeCommandExecution: async () => ({ approved: true }),
    authorizeToolUse: async () => ({ approved: true }),
    requestUserInput: async () => ({ approved: true, answers: {} }),
    listDynamicTools: () => [],
    listNativeDynamicTools: () => [],
    executeDynamicTool: async () => ({ success: true, contentItems: [] }),
  };
}

function expectPrepareSessionShape(result: RuntimePrepareSessionResult | undefined): void {
  if (!result) {
    return;
  }

  if (result.env) {
    for (const [key, value] of Object.entries(result.env)) {
      expect(typeof key).toBe("string");
      expect(typeof value).toBe("string");
    }
  }

  if (result.startRequest) {
    for (const key of Object.keys(result.startRequest)) {
      expect(ALLOWED_START_REQUEST_KEYS).toContain(key as (typeof ALLOWED_START_REQUEST_KEYS)[number]);
    }

    if (result.startRequest.approveRuntimeRequest !== undefined) {
      expect(typeof result.startRequest.approveRuntimeRequest).toBe("function");
    }
    if (result.startRequest.dynamicTools !== undefined) {
      expect(Array.isArray(result.startRequest.dynamicTools)).toBe(true);
    }
    if (result.startRequest.handleRuntimeToolCall !== undefined) {
      expect(typeof result.startRequest.handleRuntimeToolCall).toBe("function");
    }
  }
}

describe("runtime provider contract", () => {
  const builtInProviders = [
    { providerId: "claude", createProvider: createClaudeRuntimeProvider },
    { providerId: "codex", createProvider: createCodexRuntimeProvider },
    { providerId: "grok", createProvider: createGrokRuntimeProvider },
    { providerId: "pi", createProvider: createPiRuntimeProvider },
  ] as const;

  it("declares which built-in providers start a held turn without the session's conversation", () => {
    // Codex opens a fresh, confined thread for every held turn, so the host must send it the session's history.
    // The others resume held turns like any other turn and must not get that history injected on top.
    const notResuming = builtInProviders
      .filter(({ createProvider }) => createProvider().getCapabilities().resumesHeldTurns === false)
      .map(({ providerId }) => providerId);
    expect(notResuming).toEqual(["codex"]);
  });

  it("keeps built-in providers behind the shared runtime contract", () => {
    for (const { providerId, createProvider } of builtInProviders) {
      const provider = createProvider();
      expect(provider.id).toBe(providerId);
      expect(typeof provider.startSession).toBe("function");
      expect(typeof provider.getCapabilities).toBe("function");

      const capabilities = provider.getCapabilities();
      for (const key of REQUIRED_CAPABILITY_KEYS) {
        expect(capabilities[key]).toBeDefined();
      }
      for (const key of REQUIRED_BOOLEAN_CAPABILITY_KEYS) {
        expect(typeof capabilities[key]).toBe("boolean");
      }
      expect(typeof capabilities.runtimeControl.supported).toBe("boolean");
      expect(Array.isArray(capabilities.runtimeControl.operations)).toBe(true);
      expect(["none", "host"]).toContain(capabilities.dynamicTools.mode);
      expect(typeof capabilities.execution.mode).toBe("string");
      expect(typeof capabilities.sessionState.mode).toBe("string");
      expect(typeof capabilities.usage.semantics).toBe("string");
      expect(typeof capabilities.tools.permissionMode).toBe("string");
      expect(typeof capabilities.tools.accessRequirement).toBe("string");
      expect(typeof capabilities.tools.supportsParallelCalls).toBe("boolean");
      expect(typeof capabilities.systemPrompt.mode).toBe("string");
      expect(typeof capabilities.terminalEvents.guarantee).toBe("string");
      expect(typeof capabilities.skillVisibility.availability).toBe("string");
      expect(typeof capabilities.skillVisibility.loadedState).toBe("string");
      expect(Array.isArray(capabilities.modelBroker?.protocols)).toBe(true);
      expect(capabilities.modelBroker?.protocols.length).toBeGreaterThan(0);
      expect(capabilities.modelBroker?.principalIsolation).toBe(
        providerId === "claude" ? "one-shot-capability" : "none",
      );
    }
  });

  it("keeps the current provider capability matrix explicit", () => {
    expect(createClaudeRuntimeProvider().getCapabilities()).toMatchObject({
      runtimeControl: {
        supported: false,
        operations: [],
      },
      dynamicTools: {
        mode: "host",
        set: "native",
      },
      execution: {
        mode: "sdk",
      },
      sessionState: {
        mode: "provider-session-id",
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
        availability: "plugins",
        loadedState: "provider-events",
      },
      supportsSessionResume: true,
      supportsSessionFork: true,
      supportsPartialText: true,
      supportsToolHooks: true,
      supportsHostSessionHooks: true,
      supportsPlugins: true,
      supportsMcpServers: true,
      supportsRemoteSpawn: true,
      legacyEventTopicSuffix: "claude",
    });

    expect(createCodexRuntimeProvider().getCapabilities()).toMatchObject({
      runtimeControl: {
        supported: true,
        operations: [
          "goal.get",
          "goal.set",
          "goal.clear",
          "thread.list",
          "thread.read",
          "thread.rollback",
          "thread.fork",
          "turn.steer",
          "turn.interrupt",
        ],
      },
      dynamicTools: {
        mode: "host",
        set: "native",
      },
      execution: {
        mode: "subprocess-rpc",
      },
      sessionState: {
        mode: "thread-id",
        requiresCwdMatch: true,
      },
      usage: {
        semantics: "terminal-event",
      },
      tools: {
        permissionMode: "ravi-host",
        accessRequirement: "tool_surface",
        supportsParallelCalls: false,
      },
      systemPrompt: {
        mode: "append",
      },
      terminalEvents: {
        guarantee: "adapter",
      },
      skillVisibility: {
        availability: "codex-skills",
        loadedState: "instruction-sources",
      },
      supportsSessionResume: true,
      supportsSessionFork: true,
      supportsPartialText: true,
      supportsToolHooks: true,
      supportsHostSessionHooks: false,
      supportsPlugins: false,
      supportsMcpServers: false,
      supportsRemoteSpawn: false,
      toolAccessRequirement: "tool_surface",
    });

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
      supportsSessionResume: true,
      supportsSessionFork: false,
      supportsPartialText: true,
      supportsToolHooks: true,
      supportsHostSessionHooks: false,
      supportsPlugins: false,
      supportsMcpServers: false,
      supportsRemoteSpawn: false,
      toolAccessRequirement: "tool_and_executable",
    });

    expect(createPiRuntimeProvider().getCapabilities()).toMatchObject({
      runtimeControl: {
        supported: true,
        operations: [
          "session.new",
          "session.read",
          "session.switch",
          "session.compact",
          "turn.steer",
          "turn.follow_up",
          "turn.interrupt",
          "model.set",
          "thinking.set",
        ],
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
        availability: "provider",
        loadedState: "none",
      },
      supportsSessionResume: true,
      supportsSessionFork: false,
      supportsPartialText: true,
      supportsToolHooks: true,
      supportsHostSessionHooks: false,
      supportsPlugins: false,
      supportsMcpServers: false,
      supportsRemoteSpawn: false,
      toolAccessRequirement: "tool_and_executable",
    });
  });

  it("blocks unsupported bridge providers before their prepareSession can run", async () => {
    const { prepareRuntimeProviderBootstrap } = await import("./runtime-provider-bootstrap.js");
    for (const id of ["pi", "claude", "grok"]) {
      let prepared = false;
      await expect(
        prepareRuntimeProviderBootstrap({
          runtimeProvider: {
            id,
            prepareSession: () => {
              prepared = true;
            },
          },
          context: { metadata: { bridgeTurnId: "private-turn" } },
        } as any),
      ).rejects.toThrow("isolated Codex provider");
      expect(prepared).toBe(false);
    }
  });

  it("keeps prepareSession constrained to env/startRequest adapter output", async () => {
    const originalHome = process.env.HOME;
    for (const { providerId, createProvider } of builtInProviders) {
      const provider = createProvider();
      const cwd = mkdtempSync(join(tmpdir(), `ravi-provider-contract-${providerId}-`));
      const home = mkdtempSync(join(tmpdir(), `ravi-provider-contract-home-${providerId}-`));

      try {
        process.env.HOME = home;
        const result = await provider.prepareSession?.({
          agentId: "contract-agent",
          cwd,
          plugins: [],
          hostServices: createNoopHostServices(),
        });

        expectPrepareSessionShape(result);
      } finally {
        if (originalHome === undefined) {
          delete process.env.HOME;
        } else {
          process.env.HOME = originalHome;
        }
        rmSync(cwd, { recursive: true, force: true });
        rmSync(home, { recursive: true, force: true });
      }
    }
  });
});

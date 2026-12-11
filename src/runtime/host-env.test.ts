import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRuntimeEnv } from "./host-env.js";
import { pm2LaunchEnv, pm2ReadEnv } from "./managed-env-values.js";
import type { RuntimeCapabilities } from "./types.js";

const capabilities: RuntimeCapabilities = {
  runtimeControl: { supported: false, operations: [] },
  dynamicTools: { mode: "none" },
  execution: { mode: "sdk" },
  sessionState: { mode: "provider-session-id" },
  usage: { semantics: "terminal-event" },
  tools: {
    permissionMode: "ravi-host",
    accessRequirement: "tool_and_executable",
    supportsParallelCalls: false,
  },
  systemPrompt: { mode: "append" },
  terminalEvents: { guarantee: "adapter" },
  skillVisibility: { availability: "none", loadedState: "none" },
  supportsSessionResume: true,
  supportsSessionFork: true,
  supportsPartialText: true,
  supportsToolHooks: true,
  supportsPlugins: true,
  supportsMcpServers: true,
  supportsRemoteSpawn: true,
};

describe("runtime host env", () => {
  it("carries the .env names the provider received, so a key the file drops later never reaches PM2", () => {
    const daemonEnv = {
      PATH: "/usr/bin",
      EDITOR: "vi-synthetic",
      RAVI_TEST_PRIVATE_DAEMON_KEY: "kept-in-the-daemon",
      RAVI_ENV_FILE_KEYS: JSON.stringify(["EDITOR", "RAVI_TEST_PRIVATE_DAEMON_KEY"]),
    };
    const env = buildRuntimeEnv(daemonEnv, {}, undefined, capabilities, false, { runtimeProviderId: "claude" });
    expect(env.EDITOR).toBe("vi-synthetic");
    // Only what the provider holds: a name kept private to the daemon is not disclosed.
    expect(JSON.parse(env.RAVI_ENV_FILE_KEYS ?? "[]")).toEqual(["EDITOR"]);
    // The file has dropped EDITOR since: a pm2 call from the provider's process still blanks it.
    const stateDir = mkdtempSync(join(tmpdir(), "ravi-host-env-names-"));
    try {
      writeFileSync(join(stateDir, ".env"), "OTHER=x\n", { mode: 0o600 });
      expect(pm2LaunchEnv({ ...env, RAVI_STATE_DIR: stateDir }).EDITOR).toBe("");
      expect(pm2ReadEnv({ ...env, RAVI_STATE_DIR: stateDir })).not.toHaveProperty("EDITOR");
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("keeps Ravi-owned env authoritative over base and provider bootstrap env", () => {
    const env = buildRuntimeEnv(
      {
        PATH: "/usr/bin",
        RAVI_TASK_ID: "stale-task",
        RAVI_CONTEXT_KEY: "stale-context",
      },
      {
        RAVI_CONTEXT_KEY: "runtime-context",
        RAVI_SESSION_NAME: "runtime-session",
      },
      {
        RAVI_CONTEXT_KEY: "provider-context",
        RAVI_SESSION_NAME: "provider-session",
        PROVIDER_FLAG: "1",
      },
      capabilities,
    );

    expect(env.RAVI_CONTEXT_KEY).toBe("runtime-context");
    expect(env.RAVI_SESSION_NAME).toBe("runtime-session");
    expect(env.RAVI_TASK_ID).toBeUndefined();
    expect(env.PROVIDER_FLAG).toBe("1");
  });

  it("removes every known upstream credential in model-broker mode even when hooks exist", () => {
    const env = buildRuntimeEnv(
      {
        RAVI_IDENTITYD_CAPABILITY_FD: "3",
        RAVI_IDENTITYD_RUNTIME_SOCKET: "/run/ravi/identityd-runtime.sock",
        RAVI_INTELLIGENCE_REQUIRE_CAPABILITY_FD: "true",
        RAVI_MODEL_BROKER_REQUIRED: "true",
        OPENAI_API_KEY: "secret-openai",
        ANTHROPIC_AUTH_TOKEN: "secret-anthropic",
        OPENROUTER_API_KEY: "secret-openrouter",
        AWS_SECRET_ACCESS_KEY: "secret-aws",
        PATH: "/usr/bin",
      },
      { RAVI_CONTEXT_KEY: "runtime-context" },
      { RAVI_MODEL_BROKER_ACTIVE: "1" },
      capabilities,
      true,
    );
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.RAVI_IDENTITYD_CAPABILITY_FD).toBeUndefined();
    expect(env.RAVI_IDENTITYD_RUNTIME_SOCKET).toBeUndefined();
    expect(env.RAVI_INTELLIGENCE_REQUIRE_CAPABILITY_FD).toBeUndefined();
    expect(env.RAVI_MODEL_BROKER_REQUIRED).toBeUndefined();
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(env.OPENROUTER_API_KEY).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.RAVI_MODEL_BROKER_ACTIVE).toBe("1");
  });
});

import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { getAgent } from "../../router/config.js";
import { buildRegistry } from "../registry-snapshot.js";
import { buildRouteTable } from "../../sdk/gateway/route-table.js";
import { ContractError } from "../agent-contract.js";
import type { DeviceLoginProcess } from "../../runtime/provider-device-login.js";
import { resetDaemonProcessForTests } from "../../daemon-profile/process-role.js";

afterAll(() => mock.restore());

const actualCliContextModule = await import("../context.js");
mock.module("../context.js", () => ({
  ...actualCliContextModule,
  hasContext: () => true,
  fail: (message: string) => {
    throw new Error(message);
  },
}));

const { RuntimeProvidersClaudeCommands, RuntimeProvidersCodexLoginCommands, RuntimeProvidersGrokLoginCommands } =
  await import("./runtime-providers.js");

function fakeProcess(prompt: string, pid = 4242): DeviceLoginProcess {
  const stdout = new EventEmitter();
  queueMicrotask(() => stdout.emit("data", prompt));
  return {
    pid,
    stdout: stdout as unknown as NodeJS.ReadableStream,
    stderr: new EventEmitter() as unknown as NodeJS.ReadableStream,
    unref() {},
    kill() {
      return true;
    },
  };
}

async function captureConsoleAsync<T>(fn: () => Promise<T>): Promise<{ output: string; result: T }> {
  const originalLog = console.log;
  const logs: string[] = [];
  console.log = (value?: unknown) => {
    if (typeof value === "string") logs.push(value);
  };
  try {
    // Run the command first: the output exists only after it finishes.
    const result = await fn();
    return { output: logs.join("\n"), result };
  } finally {
    console.log = originalLog;
  }
}

function captureConsole<T>(fn: () => T): { output: string; result: T } {
  const originalLog = console.log;
  const logs: string[] = [];
  console.log = (value?: unknown) => {
    if (typeof value === "string") logs.push(value);
  };
  try {
    return { output: logs.join("\n"), result: fn() };
  } finally {
    console.log = originalLog;
  }
}

describe("RuntimeProvidersCommands", () => {
  let previousToken: string | undefined;
  let previousApiKey: string | undefined;

  beforeEach(async () => {
    previousToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    previousApiKey = process.env.ANTHROPIC_API_KEY;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    delete process.env.ANTHROPIC_API_KEY;
    await createIsolatedRaviState("ravi-runtime-providers-cli-");
  });

  afterEach(async () => {
    resetDaemonProcessForTests(false);
    if (previousToken === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    else process.env.CLAUDE_CODE_OAUTH_TOKEN = previousToken;
    if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previousApiKey;
    await cleanupIsolatedRaviState(process.env.RAVI_STATE_DIR);
  });

  it("refuses a Claude --label with a line break before writing the token to the env file", async () => {
    const { existsSync, readFileSync } = await import("node:fs");
    const { getRaviEnvFilePath } = await import("../../runtime/ravi-env-file.js");
    const { listRuntimeCredentials } = await import("../../runtime/credential-store.js");
    const commands = new RuntimeProvidersClaudeCommands();
    const token = "sk-ant-oat01-label-refusal-secret";
    let thrown: unknown;
    await captureConsoleAsync(async () => {
      try {
        await commands.configure(token, false, undefined, "claude-oauth\t", false, true);
      } catch (error) {
        thrown = error;
      }
    });
    expect(thrown).toBeInstanceOf(ContractError);
    const contractError = thrown as InstanceType<typeof ContractError>;
    expect(contractError.exitCode).toBe(2);
    expect(contractError.envelope().error.code).toBe("USAGE_ERROR");
    expect(JSON.stringify(contractError.envelope())).not.toContain(token);
    const envPath = getRaviEnvFilePath();
    expect(existsSync(envPath) ? readFileSync(envPath, "utf8") : "").not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(listRuntimeCredentials({ includeDisabled: true }).total).toBe(0);

    // A value made only of controls must not fall back to the default label either.
    let controlOnly: unknown;
    await captureConsoleAsync(async () => {
      try {
        await commands.configure(token, false, undefined, "\n\t", false, true);
      } catch (error) {
        controlOnly = error;
      }
    });
    expect((controlOnly as InstanceType<typeof ContractError>).code).toBe("USAGE_ERROR");
    expect(existsSync(envPath) ? readFileSync(envPath, "utf8") : "").not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(listRuntimeCredentials({ includeDisabled: true }).total).toBe(0);
  });

  it("configures Claude OAuth without echoing the token and can set the agent provider", async () => {
    const commands = new RuntimeProvidersClaudeCommands();
    const token = "sk-ant-oat01-configure-secret";
    const result = await captureConsoleAsync(() =>
      commands.configure(token, false, "main", "claude-oauth", true, true),
    );
    expect(result.output).not.toContain(token);
    const payload = result.result as {
      env: { redacted: boolean; value: string };
      credential: { id: string; authMethod: string; agentAllowlist: string[] };
      agents: Array<{ id: string; provider: string; changed: boolean }>;
    };
    expect(payload.env).toMatchObject({ redacted: true, value: "[REDACTED]" });
    expect(payload.credential.authMethod).toBe("claude-oauth");
    expect(payload.credential.agentAllowlist).toEqual(["main"]);
    expect(payload.agents).toEqual([{ id: "main", provider: "claude", changed: true }]);
    expect(getAgent("main")?.provider).toBe("claude");
    expect(JSON.stringify(payload.credential)).not.toContain(token);
  });

  it("stores an Anthropic API key only in the credential store, and the next session start resolves it", async () => {
    const { existsSync, readFileSync } = await import("node:fs");
    const { getRaviEnvFilePath } = await import("../../runtime/ravi-env-file.js");
    const { resolveRuntimeCredentialAttemptBinding } = await import("../../runtime/credential-resolver.js");
    const commands = new RuntimeProvidersClaudeCommands();
    const envFile = () => (existsSync(getRaviEnvFilePath()) ? readFileSync(getRaviEnvFilePath(), "utf8") : "");
    const resolveKey = async () => {
      const resolution = await resolveRuntimeCredentialAttemptBinding({
        runtimeProvider: "claude",
        agentId: "main",
        refreshPool: false,
        env: {},
      });
      return resolution.attemptBinding;
    };

    // sk-ant-usr: an API key without the api03 prefix must still be read as an API key, not an OAuth token.
    let credentialId = "";
    for (const [key, created] of [
      ["sk-ant-api03-configure-api-key-secret", true],
      ["sk-ant-usr-configure-rotated-key-secret", false],
    ] as const) {
      const result = await captureConsoleAsync(() => commands.configure(key, false, "main", undefined, false, true));
      // The printed JSON payload was captured, and it holds no part of the key.
      expect(result.output).toContain('"secretStore": "ravi-secret"');
      expect(result.output).not.toContain(key);
      const payload = result.result as {
        env: unknown;
        secretStore: string;
        daemonReloadRequired: boolean;
        credential: { id: string; label: string; authMethod: string; agentAllowlist: string[] };
        credentialCreated: boolean;
      };
      expect(payload).toMatchObject({ env: null, secretStore: "ravi-secret", daemonReloadRequired: false });
      expect(payload.credential).toMatchObject({
        label: "claude-api-key",
        authMethod: "api-key",
        agentAllowlist: ["main"],
      });
      // The same label rotates the key in place: one credential, the new value.
      expect(payload.credentialCreated).toBe(created);
      if (created) credentialId = payload.credential.id;
      else expect(payload.credential.id).toBe(credentialId);
      expect(JSON.stringify(payload)).not.toContain(key);

      // Neither the env file nor any process environment holds the key.
      expect(process.env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(envFile()).not.toContain("ANTHROPIC_API_KEY");
      expect(envFile()).not.toContain(key);

      // A session start resolving with an empty environment gets the key from the store: no restart, no env.
      const binding = await resolveKey();
      expect(binding?.credentialId).toBe(credentialId);
      expect(binding?.authMethod).toBe("api-key");
      expect(binding?.resolvedEnv).toEqual({ ANTHROPIC_API_KEY: key });
    }
  });

  it("rotates a renamed API-key credential in place, on the reference it already reads", async () => {
    const { renameRuntimeCredential } = await import("../../runtime/credential-rename.js");
    const { resolveRuntimeCredentialAttemptBinding } = await import("../../runtime/credential-resolver.js");
    const commands = new RuntimeProvidersClaudeCommands();
    const first = (
      await captureConsoleAsync(() =>
        commands.configure("sk-ant-api03-before-rename-secret", false, "main", undefined, false, true),
      )
    ).result as { credential: { id: string } };
    renameRuntimeCredential(first.credential.id, "claude-renamed");
    const second = (
      await captureConsoleAsync(() =>
        commands.configure("sk-ant-api03-after-rename-secret", false, "main", "claude-renamed", false, true),
      )
    ).result as { credential: { id: string }; credentialCreated: boolean };
    expect(second.credentialCreated).toBe(false);
    expect(second.credential.id).toBe(first.credential.id);
    const resolution = await resolveRuntimeCredentialAttemptBinding({
      runtimeProvider: "claude",
      agentId: "main",
      refreshPool: false,
      env: {},
    });
    expect(resolution.attemptBinding?.resolvedEnv).toEqual({ ANTHROPIC_API_KEY: "sk-ant-api03-after-rename-secret" });
  });

  it("refuses to resolve a ravi-secret binding whose stored value is gone, without leaking storage details", async () => {
    const { readdirSync, unlinkSync } = await import("node:fs");
    const { previewRuntimeCredentialResolution } = await import("../../runtime/credential-resolver.js");
    const commands = new RuntimeProvidersClaudeCommands();
    await captureConsoleAsync(() =>
      commands.configure("sk-ant-api03-missing-file-secret", false, "main", undefined, false, true),
    );
    const directory = join(process.env.RAVI_STATE_DIR!, "credential-secrets");
    for (const file of readdirSync(directory)) unlinkSync(join(directory, file));
    const preview = previewRuntimeCredentialResolution({ runtimeProvider: "claude", agentId: "main", env: {} });
    expect(preview.selected).toBeNull();
    expect(preview.rejected.map((item) => item.reason)).toEqual(["missing_secret:ravi-secret:[redacted]"]);
    expect(JSON.stringify(preview.rejected)).not.toContain(directory);
  });

  it("keeps an OAuth token on the claude-oauth path and says a reload is needed outside the daemon", async () => {
    const commands = new RuntimeProvidersClaudeCommands();
    const token = "sk-ant-oat01-outside-daemon-secret";
    const result = await captureConsoleAsync(() => commands.configure(token, false, undefined, undefined, false, true));
    const payload = result.result as {
      env: { key: string; daemonReloadRequired: boolean };
      secretStore: string;
      daemonReloadRequired: boolean;
      credential: { label: string; authMethod: string };
    };
    expect(payload.env).toMatchObject({ key: "CLAUDE_CODE_OAUTH_TOKEN", daemonReloadRequired: true });
    expect(payload).toMatchObject({ secretStore: "env", daemonReloadRequired: true });
    expect(payload.credential).toMatchObject({ label: "claude-oauth", authMethod: "claude-oauth" });
    expect(process.env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it("starts, authorizes, and completes a Codex device login", async () => {
    const commands = new RuntimeProvidersCodexLoginCommands({
      env: { ...process.env, CODEX_HOME: join(process.env.RAVI_STATE_DIR!, "codex-test-profile") },
      spawn: () =>
        fakeProcess(`
1. Open this link
 https://auth.openai.com/codex/device
2. Enter this one-time code
 ABCD-EFGH
`),
      isPidAlive: () => true,
      sleep: async () => {},
      startTimeoutMs: 200,
    });
    const started = await captureConsoleAsync(() => commands.start(true));
    const startPayload = started.result as {
      login: { id: string; verificationUrl: string; userCode: string; home: string };
    };
    expect(startPayload.login.verificationUrl).toBe("https://auth.openai.com/codex/device");
    expect(startPayload.login.userCode).toBe("ABCD-EFGH");
    expect(startPayload.login.home).toBe(join(process.env.RAVI_STATE_DIR!, "codex-test-profile"));

    // A bad --label is refused before the login is read: USAGE_ERROR, not LOGIN_NOT_READY.
    try {
      commands.complete(startPayload.login.id, "main", "codex-home\n", false, true);
      throw new Error("expected a bad label to fail");
    } catch (err) {
      expect(err).toBeInstanceOf(ContractError);
      expect((err as ContractError).code).toBe("USAGE_ERROR");
    }

    try {
      commands.complete(startPayload.login.id, "main", "codex-home", false, true);
      throw new Error("expected pending complete to fail");
    } catch (err) {
      expect(err).toBeInstanceOf(ContractError);
      expect((err as ContractError).code).toBe("LOGIN_NOT_READY");
      expect((err as ContractError).details.retryable).toBe(true);
    }

    writeFileSync(join(startPayload.login.home, "auth.json"), '{"ok":true}\n', { mode: 0o600 });
    const status = captureConsole(() => commands.status(startPayload.login.id, true));
    expect(status.result.login.status).toBe("authorized");

    const completed = captureConsole(() => commands.complete(startPayload.login.id, "main", "codex-home", false, true));
    const completePayload = completed.result as {
      credential: { runtimeProvider: string; authMethod: string };
    };
    expect(completePayload.credential).toMatchObject({ runtimeProvider: "codex", authMethod: "codex-profile" });
  });

  it("cancels a Grok login and maps not-found to the contract envelope", async () => {
    const commands = new RuntimeProvidersGrokLoginCommands({
      env: { ...process.env, GROK_HOME: join(process.env.RAVI_STATE_DIR!, "grok-test-profile") },
      spawn: () => fakeProcess("Visit https://auth.x.ai/device and enter code: WXYZ-1234\n"),
      isPidAlive: () => true,
      killPid: () => {},
      sleep: async () => {},
      startTimeoutMs: 200,
    });
    const started = await captureConsoleAsync(() => commands.start(true));
    const id = started.result.login.id;
    const cancelled = captureConsole(() => commands.cancel(id, true));
    expect(cancelled.result.login.status).toBe("cancelled");

    try {
      commands.status("plogin_missing", true);
      throw new Error("expected failure");
    } catch (err) {
      expect(err).toBeInstanceOf(ContractError);
      expect((err as ContractError).code).toBe("LOGIN_NOT_FOUND");
      expect((err as ContractError).exitCode).toBe(1);
    }
  });

  it("registers the Hub gateway paths", () => {
    const table = buildRouteTable(
      buildRegistry([
        RuntimeProvidersClaudeCommands,
        RuntimeProvidersCodexLoginCommands,
        RuntimeProvidersGrokLoginCommands,
      ]),
    );
    expect([...table.byPath.keys()].sort()).toEqual([
      "/api/v1/runtime/providers/claude/configure",
      "/api/v1/runtime/providers/codex/login/cancel",
      "/api/v1/runtime/providers/codex/login/complete",
      "/api/v1/runtime/providers/codex/login/start",
      "/api/v1/runtime/providers/codex/login/status",
      "/api/v1/runtime/providers/grok/login/cancel",
      "/api/v1/runtime/providers/grok/login/complete",
      "/api/v1/runtime/providers/grok/login/start",
      "/api/v1/runtime/providers/grok/login/status",
    ]);
  });
});
